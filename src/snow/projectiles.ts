import * as THREE from 'three';
import { G, GRAVITY, RAPIER, getTag, groups, world } from '../core/physics';
import { clamp, rand, saturate } from '../core/util';
import type { SnowBodies, SnowBody } from './bodies';
import type { SnowField } from './field';
import { Fx, lumpGeometry } from './fx';
import { makeSnowMaterial } from './material';

export interface Ball {
  p: THREE.Vector3;
  v: THREE.Vector3;
  p0: THREE.Vector3;
  spin: THREE.Vector3;
  q: THREE.Quaternion;
  r: number;
  dens: number;
  mass: number;
  team: number; // 0 — игрок и союзники, 1 — хулиганы
  byPlayer: boolean;
  from: SnowBody | null;
  age: number;
}

const AIR = 1.34; // плотность морозного воздуха, кг/м³
const MAX = 90;
const seg = new THREE.Vector3(), dir = new THREE.Vector3(), t1 = new THREE.Vector3(), t2 = new THREE.Vector3(), nrm = new THREE.Vector3();
const qd = new THREE.Quaternion(), m4 = new THREE.Matrix4(), sc = new THREE.Vector3();

export const ballMass = (r: number, dens: number) => (4 / 3) * Math.PI * r ** 3 * dens;

/** Аэродинамика шара: сопротивление (v²) и сила Магнуса от подкрутки. */
export function aero(v: THREE.Vector3, spin: THREE.Vector3, r: number, m: number, wind: THREE.Vector3, dt: number) {
  const rx = v.x - wind.x, ry = v.y - wind.y, rz = v.z - wind.z;
  const s = Math.hypot(rx, ry, rz), A = Math.PI * r * r;
  const kd = (0.5 * AIR * 0.47 * A * s) / m;
  const cl = 0.5 * AIR * A * r * 0.9 / m;
  v.x += (-kd * rx + cl * (spin.y * rz - spin.z * ry)) * dt;
  v.y += (-kd * ry + cl * (spin.z * rx - spin.x * rz) - GRAVITY) * dt;
  v.z += (-kd * rz + cl * (spin.x * ry - spin.y * rx)) * dt;
}

export class Projectiles {
  balls: Ball[] = [];
  private mesh: THREE.InstancedMesh;
  /** Крона дерева: проверка пролёта сквозь ветви. */
  canopy: ((p: THREE.Vector3, v: THREE.Vector3, mass: number) => boolean) | null = null;
  playerHit: ((b: Ball) => boolean) | null = null;
  onBody: ((b: Ball, target: SnowBody, destroyed: boolean, point: THREE.Vector3) => void) | null = null;
  onProp: ((b: Ball, kind: string, ref: unknown, point: THREE.Vector3) => void) | null = null;

  constructor(scene: THREE.Scene, private field: SnowField, private bodies: SnowBodies, private fx: Fx) {
    this.mesh = new THREE.InstancedMesh(lumpGeometry(4, 0.13, 2.2), makeSnowMaterial({ mode: 'object', pack: 0.5 }), MAX);
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    scene.add(this.mesh);
  }

  launch(p: THREE.Vector3, v: THREE.Vector3, r: number, dens: number, team: number, byPlayer: boolean, from: SnowBody | null = null, spin?: THREE.Vector3) {
    if (this.balls.length >= MAX) this.balls.shift();
    this.balls.push({
      p: p.clone(), p0: p.clone(), v: v.clone(), spin: spin?.clone() ?? new THREE.Vector3(rand(-6, 6), rand(-6, 6), rand(-6, 6)),
      q: new THREE.Quaternion().random(), r, dens, mass: ballMass(r, dens), team, byPlayer, from, age: 0,
    });
  }

  /** Начальная скорость, чтобы попасть в цель с учётом сопротивления и ветра. */
  aim(from: THREE.Vector3, to: THREE.Vector3, speed: number, r: number, dens: number, lob = false) {
    const m = ballMass(r, dens), d = Math.hypot(to.x - from.x, to.z - from.z);
    let yaw = Math.atan2(to.x - from.x, to.z - from.z), pitch = lob ? 0.95 : Math.atan2(to.y - from.y, d) + d * 0.012;
    const v = new THREE.Vector3(), p = new THREE.Vector3(), zero = new THREE.Vector3();
    for (let n = 0; n < 9; n++) {
      v.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)).multiplyScalar(speed);
      p.copy(from);
      let t = 0;
      while (t < 4 && Math.hypot(p.x - from.x, p.z - from.z) < d) {
        aero(v, zero, r, m, this.fx.wind, 1 / 60);
        p.addScaledVector(v, 1 / 60);
        t += 1 / 60;
      }
      const ey = to.y - p.y;
      const got = Math.atan2(p.x - from.x, p.z - from.z), want = Math.atan2(to.x - from.x, to.z - from.z);
      yaw += (want - got) * 0.9;
      pitch = clamp(pitch + (ey / Math.max(d, 1)) * (lob ? -0.55 : 0.85), -1.2, 1.35);
    }
    return v.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)).multiplyScalar(speed);
  }

  step(dt: number) {
    const SUB = 3, h = dt / SUB;
    for (let i = this.balls.length - 1; i >= 0; i--) {
      const b = this.balls[i];
      b.p0.copy(b.p);
      b.age += dt;
      let dead = b.age > 9 || b.p.y < -10;
      for (let s = 0; s < SUB && !dead; s++) {
        aero(b.v, b.spin, b.r, b.mass, this.fx.wind, h);
        seg.copy(b.v).multiplyScalar(h);
        dead = this.collide(b, seg, h);
        if (!dead) b.p.add(seg);
      }
      const w = b.spin.length();
      if (w > 0.01) b.q.premultiply(qd.setFromAxisAngle(t1.copy(b.spin).divideScalar(w), w * dt));
      // снежный шлейф у рыхлых снежков
      if (!dead && b.dens < 430 && Math.random() < 0.5) this.fx.grain(b.p.x, b.p.y, b.p.z, b.v.x * 0.3, b.v.y * 0.3, b.v.z * 0.3, rand(0.006, 0.012), 1.4, 0, 0.0005);
      if (dead) this.balls.splice(i, 1);
    }
    // снежки сбивают друг друга в воздухе
    for (let i = this.balls.length - 1; i > 0; i--)
      for (let j = i - 1; j >= 0; j--) {
        const a = this.balls[i], b = this.balls[j];
        if (!a || !b || a.team === b.team || a.p.distanceTo(b.p) > a.r + b.r + 0.06) continue;
        for (const q of [a, b]) this.puff(q, t1.set(0, 1, 0), 0.8);
        this.fx.sound?.('splat', a.p, 0.9, 1.3);
        this.balls.splice(i, 1);
        this.balls.splice(j, 1);
        i--;
        break;
      }
  }

  private puff(b: Ball, n: THREE.Vector3, k = 1) {
    const E = 0.5 * b.mass * b.v.lengthSq();
    this.fx.burst(b.p, n, { grains: (50 + E * 1.1) * k, powder: 8 + E * 0.12, speed: 1.4 + b.v.length() * 0.13, kg: b.mass * 0.7, spread: b.r });
  }

  private collide(b: Ball, d: THREE.Vector3, _h: number): boolean {
    const len = d.length();
    if (len < 1e-6) return false;
    dir.copy(d).divideScalar(len);

    if (!b.byPlayer && this.playerHit?.(b)) return true;

    // 1. Комья и снеговики — точная поверхность
    for (const s of this.bodies.list) {
      if (s === b.from || s.held || (b.from && b.age < 0.35 && s.root() === b.from.root())) continue;
      if (b.p.distanceToSquared(s.curP) > (s.maxR + b.r + len) ** 2) continue;
      for (let k = 1; k <= 3; k++) {
        t1.copy(b.p).addScaledVector(d, k / 3);
        t2.copy(t1).sub(s.curP);
        const l = t2.length();
        if (l < s.radiusAt(s.toLocalDir(nrm.copy(t2).divideScalar(l || 1), t2)) + b.r * 0.7) {
          const point = s.curP.clone().addScaledVector(nrm, l - b.r * 0.5);
          const destroyed = this.bodies.hit(s, point, b.v, b.mass, b.r, b.dens, b.byPlayer ? 1 : 2);
          this.fx.sound?.('splat', point, saturate(0.35 + b.v.length() / 30), b.dens > 520 ? 0.8 : 1);
          this.onBody?.(b, s, destroyed, point);
          return true;
        }
      }
    }

    // 2. Стволы, дом, банки, мишени
    const hit = world.castRayAndGetNormal(
      new RAPIER.Ray(b.p, dir), len + b.r * 0.8, true, undefined, groups(G.FRAG, G.STATIC | G.PROP | G.ITEM),
    );
    if (hit) {
      const pt = new THREE.Vector3().copy(b.p).addScaledVector(dir, hit.timeOfImpact);
      nrm.set(hit.normal.x, hit.normal.y, hit.normal.z);
      const tag = getTag(hit.collider.handle);
      tag?.wake?.();
      const rb = hit.collider.parent();
      // неупругий удар: лёгкая банка не может улететь быстрее снежка
      const M = rb?.isDynamic() ? rb.mass() : Infinity, J = (Number.isFinite(M) ? (b.mass * M) / (b.mass + M) : b.mass) * 1.15;
      if (rb?.isDynamic()) rb.applyImpulseAtPoint({ x: b.v.x * J, y: b.v.y * J, z: b.v.z * J }, pt, true);
      b.p.copy(pt);
      this.puff(b, nrm);
      const E = 0.5 * b.mass * b.v.lengthSq();
      if (!rb?.isDynamic()) this.fx.splat(pt.addScaledVector(nrm, 0.004), nrm, b.r * 1.25);
      this.fx.sound?.(tag?.kind === 'metal' ? 'clang' : tag?.kind === 'glass' ? 'glass' : tag?.kind === 'wood' || tag?.kind === 'tree' || tag?.kind === 'house' ? 'knock' : 'splat', pt, saturate(0.3 + E / 70));
      this.fx.sound?.('splat', pt, 0.5);
      tag?.onHit?.(pt, b.v, b.mass);
      this.onProp?.(b, tag?.kind ?? 'prop', tag?.ref, pt);
      return true;
    }

    // 3. Ветви
    if (this.canopy?.(b.p, b.v, b.mass)) {
      this.puff(b, t1.set(0, -0.5, 0), 0.5);
      this.fx.sound?.('branch', b.p, 0.7);
      return true;
    }

    // 4. Земля: воронка, выброс, снежок остаётся в снегу
    t1.copy(b.p).add(d);
    const h = this.field.height(t1.x, t1.z);
    if (t1.y - b.r * 0.4 < h) {
      this.field.normal(t1.x, t1.z, nrm, 0.2);
      const sp = b.v.length(), E = 0.5 * b.mass * sp * sp;
      const depth = clamp(0.03 + E * 0.0022, 0.03, 0.24), rad = b.r * 1.4 + 0.035 + E * 0.0006;
      const ej = this.field.crater(t1.x, t1.z, rad, depth);
      b.p.set(t1.x, h + 0.02, t1.z);
      // выброс летит вперёд по ходу броска
      t2.copy(dir).setY(0).multiplyScalar(0.55).add(nrm).normalize();
      this.fx.burst(b.p, t2, { grains: 45 + E * 1.3, powder: 10 + E * 0.16, speed: 1.3 + sp * 0.1, kg: ej + b.mass * 0.4, spread: rad * 0.7 });
      this.field.add(t1.x + dir.x * 0.05, t1.z + dir.z * 0.05, b.mass * 0.6, rad, 0.6);
      this.fx.sound?.(this.field.isIce(t1.x, t1.z) ? 'ice' : 'poof', b.p, saturate(0.25 + E / 80));
      return true;
    }
    return false;
  }

  render(alpha: number) {
    this.balls.forEach((b, i) => {
      m4.compose(t1.lerpVectors(b.p0, b.p, alpha), b.q, sc.setScalar(b.r));
      this.mesh.setMatrixAt(i, m4);
    });
    this.mesh.count = this.balls.length;
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}
