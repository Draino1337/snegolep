import * as THREE from 'three';
import { ALL, G, GRAVITY, RAPIER, groups, world } from '../core/physics';
import type { Input } from '../core/input';
import { clamp, damp, lerp, noise2, rand, saturate } from '../core/util';
import type { Fx } from '../snow/fx';
import type { SnowField } from '../snow/field';
import type { SnowBody } from '../snow/bodies';
import { BOUND } from '../world/terrain';

const EYE = 1.62, RAD = 0.3;

export class Player {
  pos = new THREE.Vector3(1.5, 0, 9);
  prev = new THREE.Vector3();
  vel = new THREE.Vector3();
  yaw = 0.1;
  pitch = -0.04;
  grounded = true;
  crouch = 0;
  crouchTarget = 0;
  speedMul = 1;
  maxSpeed = 99;
  running = false;
  sink = 0;
  onIce = false;
  stride = 0;
  bobX = 0;
  bobY = 0;
  shake = 0;
  bobScale = 1;
  roll = 0;
  fov = 72;
  steps = 0;
  /** Ком, который игрок несёт: сквозь него можно ходить. */
  carrying: SnowBody | null = null;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  private kcc: RAPIER.KinematicCharacterController;
  private side = 1;
  private landV = 0;
  private dip = 0;
  private stepAcc = 0;

  constructor(private field: SnowField, private fx: Fx) {
    this.body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
    this.collider = world.createCollider(RAPIER.ColliderDesc.capsule(0.52, RAD).setCollisionGroups(groups(G.PLAYER, ALL & ~G.TERRAIN)).setFriction(0.3), this.body);
    this.kcc = world.createCharacterController(0.02);
    this.kcc.setSlideEnabled(true);
    this.kcc.enableAutostep(0.32, 0.12, false);
    this.kcc.setApplyImpulsesToDynamicBodies(true);
    this.kcc.setCharacterMass(55);
    this.spawn(1.5, 9, 0.1);
  }

  spawn(x: number, z: number, yaw: number) {
    this.pos.set(x, this.field.standHeight(x, z), z);
    this.prev.copy(this.pos);
    this.vel.set(0, 0, 0);
    this.yaw = yaw;
    this.pitch = -0.05;
    this.body.setTranslation({ x, y: this.pos.y + 0.87, z }, true);
  }

  forward(out = new THREE.Vector3()) {
    return out.set(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
  }
  eye(out = new THREE.Vector3()) {
    return out.set(this.pos.x, this.pos.y + EYE - this.crouch * 0.7, this.pos.z);
  }

  look(input: Input) {
    this.yaw -= input.lookX;
    this.pitch = clamp(this.pitch - input.lookY, -1.45, 1.4);
  }

  step(input: Input, dt: number, active: boolean) {
    this.prev.copy(this.pos);
    const p = this.pos, v = this.vel;
    let mx = active ? input.moveX : 0, my = active ? input.moveY : 0;
    const ml = Math.hypot(mx, my);
    if (ml > 1) { mx /= ml; my /= ml; }
    this.running = active && (input.held('ShiftLeft') || input.held('ShiftRight') || (input.touch && ml > 0.96)) && my > 0.3;

    const surf = this.field.height(p.x, p.z), stand = this.field.standHeight(p.x, p.z);
    this.sink = Math.max(0, surf - stand);
    this.onIce = this.field.isIce(p.x, p.z);

    // глубокий снег вязнет: чем глубже провалилась нога, тем медленнее шаг
    const wade = 1 / (1 + this.sink * 1.9);
    const top = Math.min(this.maxSpeed, (this.running ? 5.9 : 3.5) * wade * this.speedMul * (1 - this.crouch * 0.4));
    const s = Math.sin(this.yaw), c = Math.cos(this.yaw);
    const tx = (mx * c - my * s) * top, tz = (-mx * s - my * c) * top;
    const acc = !this.grounded ? 2.2 : this.onIce ? 1.1 : 11;
    v.x = damp(v.x, tx, acc, dt);
    v.z = damp(v.z, tz, acc, dt);
    if (this.grounded && !this.onIce) {
      // уклон притормаживает на подъёме и ускоряет на спуске
      const e = 0.35;
      const gx = (this.field.ground(p.x + e, p.z) - this.field.ground(p.x - e, p.z)) / (2 * e);
      const gz = (this.field.ground(p.x, p.z + e) - this.field.ground(p.x, p.z - e)) / (2 * e);
      v.x -= gx * 2.4 * dt * 3;
      v.z -= gz * 2.4 * dt * 3;
    }
    if (active && this.grounded && input.held('Space')) {
      v.y = 4.5 * (0.72 + 0.28 * wade);
      this.grounded = false;
      this.fx.sound?.('jump', null, 0.5);
    }
    v.y -= GRAVITY * dt;

    const held = this.carrying;
    this.kcc.computeColliderMovement(
      this.collider,
      { x: v.x * dt, y: this.grounded ? 0 : v.y * dt, z: v.z * dt },
      RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
      groups(G.PLAYER, G.STATIC | G.SNOW | G.PROP),
      held ? (col) => col.handle !== held.collider.handle : undefined,
    );
    const m = this.kcc.computedMovement();
    let nx = clamp(p.x + m.x, -BOUND + 0.4, BOUND - 0.4), nz = clamp(p.z + m.z, -BOUND + 0.4, BOUND - 0.4);
    // стенка из плотного снега не пускает
    const wall = (x: number, z: number) => this.field.standHeight(x, z) - p.y > 0.52;
    const fx = nx + Math.sign(m.x) * 0.16, fz = nz + Math.sign(m.z) * 0.16;
    if (wall(fx, nz)) { nx = p.x; v.x *= 0.2; }
    if (wall(nx, fz)) { nz = p.z; v.z *= 0.2; }
    // реальная скорость после столкновений
    const ax = (nx - p.x) / dt, az = (nz - p.z) / dt;
    if (Math.abs(ax) < Math.abs(v.x)) v.x = lerp(v.x, ax, 0.5);
    if (Math.abs(az) < Math.abs(v.z)) v.z = lerp(v.z, az, 0.5);
    p.x = nx;
    p.z = nz;

    const floor = this.field.standHeight(p.x, p.z);
    const onProp = !this.grounded && this.kcc.computedGrounded() && v.y <= 0;
    if (this.grounded) {
      if (p.y - floor > 0.4) {
        // стояли на ящике или кoме и сошли с него
        if (!this.probe()) this.grounded = false;
      } else {
        p.y = damp(p.y, floor, floor > p.y ? 16 : 11, dt);
        v.y = 0;
      }
    } else {
      p.y += m.y;
      if (p.y <= floor) {
        this.land(-v.y);
        p.y = floor;
        v.y = 0;
        this.grounded = true;
      } else if (onProp) {
        v.y = 0;
        this.grounded = true;
      }
    }

    // шаги
    const sp = Math.hypot(v.x, v.z);
    if (this.grounded && sp > 0.25) {
      const L = lerp(0.62, 1.02, saturate((sp - 1.5) / 4));
      this.stepAcc += sp * dt;
      this.stride += (sp * dt * Math.PI) / L;
      if (this.stepAcc >= L) {
        this.stepAcc = 0;
        this.footstep(sp);
      }
    }
    this.dip = damp(this.dip, 0, 9, dt);
    this.crouch = damp(this.crouch, this.crouchTarget, 11, dt);
    this.shake = damp(this.shake, 0, 6, dt);
    this.body.setNextKinematicTranslation({ x: p.x, y: p.y + 0.87, z: p.z });
  }

  private probe() {
    const hit = world.castRay(new RAPIER.Ray({ x: this.pos.x, y: this.pos.y + 0.2, z: this.pos.z }, { x: 0, y: -1, z: 0 }), 0.4, true, undefined, groups(G.PLAYER, G.STATIC | G.SNOW | G.PROP));
    return !!hit;
  }

  private footstep(sp: number) {
    this.side = -this.side;
    this.steps++;
    const s = Math.sin(this.yaw), c = Math.cos(this.yaw), p = this.pos;
    const fx = p.x + c * this.side * 0.11, fz = p.z - s * this.side * 0.11;
    if (this.pos.y - this.field.standHeight(fx, fz) > 0.4) return void this.fx.sound?.('knock', null, 0.15);
    // стопа развёрнута по ходу движения
    const yaw = Math.atan2(-this.vel.x, -this.vel.z);
    const back = Math.cos(yaw - this.yaw) < -0.2 ? yaw + Math.PI : yaw;
    const d = this.field.footprint(fx, fz, back - this.side * 0.09, this.side);
    if (this.onIce) this.fx.sound?.('ice', null, 0.25);
    else this.fx.sound?.('step', null, clamp(0.35 + d * 2.4 + sp * 0.04, 0.3, 1));
    if (d > 0.05) {
      this.fx.burst(new THREE.Vector3(fx, this.field.height(fx, fz) + 0.05, fz), new THREE.Vector3(this.vel.x * 0.16, 0.5, this.vel.z * 0.16), { grains: 5 + sp * 2.5, powder: sp > 4 ? 2 : 0, speed: 0.7 + sp * 0.12, kg: 0.01, spread: 0.1 });
    }
  }

  private land(v: number) {
    this.landV = v;
    if (v < 1.2) return;
    this.dip = clamp(v * 0.045, 0, 0.35);
    for (const k of [-1, 1]) this.field.footprint(this.pos.x + Math.cos(this.yaw) * 0.12 * k, this.pos.z - Math.sin(this.yaw) * 0.12 * k, this.yaw, k, 1.08);
    this.fx.burst(this.pos.clone().setY(this.pos.y + 0.15), new THREE.Vector3(0, 0.6, 0), { grains: 14 + v * 7, powder: v * 1.3, speed: 1 + v * 0.14, kg: 0.05, spread: 0.25 });
    this.fx.sound?.('step', null, clamp(v / 6, 0.3, 1));
  }

  applyCamera(cam: THREE.PerspectiveCamera, alpha: number, dt: number, time: number) {
    const sp = Math.hypot(this.vel.x, this.vel.z), k = this.grounded ? saturate(sp / 3) * this.bobScale : 0;
    this.bobY = damp(this.bobY, Math.abs(Math.sin(this.stride)) * 0.055 * k, 14, dt);
    this.bobX = damp(this.bobX, Math.cos(this.stride) * 0.028 * k, 14, dt);
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const side = (this.vel.x * c - this.vel.z * s) / 5;
    this.roll = damp(this.roll, -side * 0.018, 7, dt);
    cam.position.lerpVectors(this.prev, this.pos, alpha);
    cam.position.y += EYE - this.crouch * 0.7 - this.dip + this.bobY - 0.03 * k;
    cam.position.x += c * this.bobX;
    cam.position.z -= s * this.bobX;
    const sh = this.shake;
    cam.rotation.set(this.pitch + noise2(time * 14, 1) * 0.05 * sh, this.yaw + noise2(time * 14, 5) * 0.05 * sh, this.roll + noise2(time * 12, 9) * 0.06 * sh, 'YXZ');
    const f = damp(cam.fov, this.fov + (this.running && sp > 3 ? 6 : 0), 6, dt);
    if (Math.abs(f - cam.fov) > 0.01) {
      cam.fov = f;
      cam.updateProjectionMatrix();
    }
  }
}
export { rand };
