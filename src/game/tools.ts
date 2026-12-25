import * as THREE from 'three';
import { ALL, G, STEP, groups } from '../core/physics';
import type { Input } from '../core/input';
import { clamp, damp, lerp, rand, saturate, smoothstep } from '../core/util';
import { BALL_DENSITY, MAX_R, SnowBodies, SnowBody, type RayHit } from '../snow/bodies';
import type { SnowField } from '../snow/field';
import type { Fx } from '../snow/fx';
import { Projectiles, ballMass } from '../snow/projectiles';
import { SPOTS } from '../world/terrain';
import type { Yard } from '../world/yard';
import { DECOR, DecorSystem, decorDef } from './decor';
import type { Hands, Pose } from './hands';
import type { Player } from './player';
import type { Snowman, Snowmen } from './snowman';

export const TOOLS = ['throw', 'roll', 'sculpt', 'shovel', 'decor'] as const;
export type Tool = (typeof TOOLS)[number];
export type Prompt = [key: string, label: string];

const LIFT = 150; // кг, богатырский предел
const v1 = new THREE.Vector3(), v2 = new THREE.Vector3();

export interface Rating {
  score: number;
  stars: number;
  mass: number;
  height: number;
  missing: string[];
  ready: boolean;
}

export function rate(stack: SnowBody[]): Rating {
  const n = stack.length;
  const ids = stack.flatMap((b) => b.decor.map((d) => d.id));
  const has = (id: string, c = 1) => ids.filter((x) => x === id).length >= c;
  let score = n === 3 ? 26 : n === 2 ? 17 : n >= 4 ? 21 : 0;
  if (n > 1) {
    let e = 0;
    for (let i = 1; i < n; i++) e += Math.abs(stack[i].R / stack[i - 1].R - 0.74);
    score += 24 * saturate(1 - (e / (n - 1)) * 2.6);
    const off = Math.hypot(stack[n - 1].curP.x - stack[0].curP.x, stack[n - 1].curP.z - stack[0].curP.z);
    score += 10 * saturate(1 - off / (stack[0].R * 0.9));
  }
  score += (has('eye', 2) ? 9 : 0) + (has('carrot') ? 9 : 0) + (has('mouth') ? 5 : 0) + (has('arm', 2) ? 7 : has('arm') ? 3 : 0);
  score += (has('hat') || has('bucket') || has('santa') ? 6 : 0) + (has('scarf') ? 5 : 0) + (has('broom') ? 2 : 0);
  score = Math.min(100, Math.round(score));
  const missing: string[] = [];
  if (n < 2) missing.push('ещё один ком сверху');
  if (!has('eye', 2)) missing.push('глаза');
  if (!has('carrot')) missing.push('морковка');
  if (!has('arm')) missing.push('рука');
  const top = stack[n - 1], b = stack[0];
  return {
    score, stars: score >= 88 ? 5 : score >= 72 ? 4 : score >= 52 ? 3 : score >= 32 ? 2 : 1,
    mass: stack.reduce((s, p) => s + p.mass, 0),
    height: n ? top.curP.y + top.R - (b.curP.y - b.R) : 0,
    missing, ready: missing.length === 0,
  };
}

export class Tools {
  tool: Tool = 'throw';
  kg = 0;
  dens = 300;
  charge = 0;
  carry: SnowBody | null = null;
  place: SnowBody | null = null;
  pushing: SnowBody | null = null;
  hit: RayHit | null = null;
  brush = 0.11;
  decorIdx = 0;
  spin = 0;
  scale = 1;
  shovelKg = 0;
  prompts: Prompt[] = [];
  info = '';
  thrown = 0;
  onEvent: ((e: string, data?: unknown) => void) | null = null;
  toast: ((s: string) => void) | null = null;
  private busy = 0; // длительность текущего жеста
  private act = '';
  private throwT = 0;
  private charging = false;
  private packT = 0;
  private curve = 0;
  private sculptT = 0;
  private terrainHit = new THREE.Vector3();
  private terrainOk = false;
  private ring: THREE.Mesh;
  private ghost: THREE.Mesh;
  private ghostItem: THREE.Object3D | null = null;
  private ghostId = '';
  private digAt = new THREE.Vector3();
  private glance = 0; // секунды, пока взгляд опускается к новому кому

  constructor(
    private scene: THREE.Scene, private cam: THREE.PerspectiveCamera, private player: Player, private field: SnowField, private bodies: SnowBodies,
    private balls: Projectiles, private fx: Fx, private decor: DecorSystem, private men: Snowmen, private yard: Yard, readonly hands: Hands,
  ) {
    this.ring = new THREE.Mesh(new THREE.TorusGeometry(1, 0.03, 8, 48), new THREE.MeshBasicMaterial({ color: 0xff7a2f, transparent: true, opacity: 0.9, depthTest: false }));
    this.ring.renderOrder = 8;
    this.ghost = new THREE.Mesh(
      new THREE.SphereGeometry(1, 40, 26),
      new THREE.ShaderMaterial({
        transparent: true, depthWrite: false,
        vertexShader: 'varying float vF; void main(){ vec4 mv = modelViewMatrix * vec4(position,1.); vec3 n = normalize(normalMatrix*normal); vF = 1. - abs(dot(n, normalize(-mv.xyz))); gl_Position = projectionMatrix*mv; }',
        fragmentShader: 'varying float vF; void main(){ gl_FragColor = vec4(vec3(1.6,.62,.2), .08 + pow(vF, 2.2) * .8); }',
      }),
    );
    scene.add(this.ring, this.ghost);
    this.ring.visible = this.ghost.visible = false;
  }

  get ballR() {
    return this.kg > 0 ? Math.cbrt((3 * this.kg) / (4 * Math.PI * this.dens)) : 0;
  }
  get densCap() {
    return lerp(340, 700, this.bodies.stickiness);
  }

  select(t: Tool) {
    if (this.tool === t) return;
    this.tool = t;
    this.charge = 0;
    this.charging = false;
    this.fx.sound?.('tick', null, 0.8);
    this.onEvent?.('tool', t);
  }

  reset() {
    if (this.carry) this.drop();
    this.kg = this.shovelKg = this.charge = 0;
    this.charging = false;
    this.act = '';
    this.pushing = null;
  }

  // ───────────────────────── кадр ─────────────────────────
  update(input: Input, dt: number, active: boolean) {
    const eye = this.cam.position, dir = this.cam.getWorldDirection(v1).clone();
    this.throwT = Math.max(0, this.throwT - dt);
    this.busy = Math.max(0, this.busy - dt);
    this.curve = damp(this.curve, active ? input.lookX / Math.max(dt, 0.004) : 0, 10, dt);

    this.hit = this.bodies.raycast(eye, dir, 4.2, this.carry);
    const tt = this.field.raycast(eye, dir, 5.5);
    this.terrainOk = tt > 0;
    if (tt > 0) this.terrainHit.copy(eye).addScaledVector(dir, tt);
    if (this.hit && tt > 0 && tt < this.hit.t - 0.05) this.hit = null;

    if (active) {
      for (let i = 0; i < TOOLS.length; i++) if (input.pressed('Digit' + (i + 1))) this.select(TOOLS[i]);
      if (input.wheel && (this.tool === 'throw' || this.tool === 'roll' || this.tool === 'shovel')) {
        const i = TOOLS.indexOf(this.tool);
        this.select(TOOLS[(i + Math.sign(input.wheel) + TOOLS.length) % TOOLS.length]);
        input.wheel = 0;
      }
      if (input.pressed('KeyE')) this.interact();
      if (input.pressed('KeyG')) this.enliven();
    }

    let pose: Pose = 'idle';
    this.player.crouchTarget = 0;
    this.ring.visible = false;
    if (this.ghostItem) this.ghostItem.visible = false;
    if (!this.carry) {
      switch (this.tool) {
        case 'throw': pose = this.throwTool(input, dt, active); break;
        case 'roll': pose = this.rollTool(input, dt, active); break;
        case 'sculpt': pose = this.sculptTool(input, dt, active, dir); break;
        case 'shovel': pose = this.shovelTool(input, dt, active, dir); break;
        case 'decor': pose = this.decorTool(input, dt, active, dir); break;
      }
    } else {
      pose = 'carry';
      if (active && input.pressed('Mouse0')) this.interact();
    }
    if (this.tool !== 'roll' || this.carry) this.pushing = null;

    this.findPlace();
    this.hands.pose = pose;
    this.hands.shovelLoad = this.shovelKg;
    this.hands.setItem(this.tool === 'decor' ? DECOR[this.decorIdx].id : '', this.tool === 'decor' ? DECOR[this.decorIdx].build : null);
    this.describe(active);
  }

  // ───────────────────────── 1. снежок ─────────────────────────
  private takeSnow(want: number, ahead = 0.55, r = 0.17) {
    const p = this.player.pos, f = this.player.forward(v2);
    const x = p.x + f.x * ahead + rand(-0.05, 0.05), z = p.z + f.z * ahead + rand(-0.05, 0.05);
    this.digAt.set(x, this.field.height(x, z), z);
    const got = this.field.dig(x, z, r, 0.2, want);
    if (got > 0.03) this.fx.burst(this.digAt, new THREE.Vector3(0, 1, 0), { grains: 16, powder: 3, speed: 0.9, kg: 0.01, spread: r * 0.6 });
    return got;
  }

  private throwTool(input: Input, dt: number, active: boolean): Pose {
    const L = active && input.held('Mouse0'), Rm = active && input.held('Mouse2');
    if (this.act === 'scoop') {
      this.player.crouchTarget = 0.62;
      if (this.busy <= 0) {
        const got = this.takeSnow(0.36);
        this.act = '';
        if (got < 0.08) this.toast?.('Здесь нет снега');
        else {
          const m = this.kg + got;
          this.dens = (this.dens * this.kg + 290 * got) / m;
          this.kg = m;
          this.onEvent?.('scoop');
        }
      }
      return 'scoop';
    }
    if (this.throwT > 0) return 'throw';
    if (active && input.pressed('KeyF')) this.ballToGround();
    if (active && input.pressed('KeyR') && this.kg > 0 && this.kg < 2.1) return this.startScoop();
    if ((L || Rm) && this.kg <= 0) return this.startScoop();

    if (this.charging && !L) {
      this.throwBall();
      return 'throw';
    }
    if (L && this.kg > 0) {
      this.charging = true;
      this.charge = Math.min(1, this.charge + dt / 0.8);
      // пока замахиваемся, снежок немного уминается
      this.dens = Math.min(Math.max(this.dens, Math.min(420, this.densCap)), this.dens + 160 * dt);
      return 'charge';
    }
    this.charge = 0;
    if (Rm && this.kg > 0) {
      const cap = this.densCap;
      if (this.dens < cap - 2) {
        this.dens = Math.min(cap, this.dens + dt * 190 * (1.15 - this.dens / 900));
        this.packT -= dt;
        if (this.packT <= 0) {
          this.packT = 0.23;
          this.fx.sound?.('squeak', null, 0.55, 0.8 + (this.dens / 700) * 0.6);
          const p = this.hands.ball.getWorldPosition(v2);
          this.fx.burst(p, new THREE.Vector3(0, -0.4, 0), { grains: 4, powder: 0, speed: 0.4, kg: 0.002, spread: 0.05 });
        }
      }
      return 'pack';
    }
    return this.kg > 0 ? 'hold' : 'idle';
  }
  private startScoop(): Pose {
    this.act = 'scoop';
    this.busy = 0.3;
    this.fx.sound?.('scoop', null, 0.7);
    return 'scoop';
  }

  private throwBall() {
    const dir = this.cam.getWorldDirection(new THREE.Vector3());
    const r = this.ballR, m = ballMass(r, this.dens);
    const right = v2.set(1, 0, 0).applyQuaternion(this.cam.quaternion).clone();
    const from = this.cam.position.clone().addScaledVector(dir, 0.35).addScaledVector(right, 0.16);
    from.y -= 0.03;
    const speed = lerp(8, 27, Math.pow(saturate(this.charge), 0.8)) / (1 + m * 0.22);
    // сходимся к перекрестью: рука правее глаз
    const aimAt = this.cam.position.clone().addScaledVector(dir, 22);
    const v = aimAt.sub(from).normalize().multiplyScalar(speed);
    v.y += speed * 0.035;
    v.add(new THREE.Vector3(this.player.vel.x, 0, this.player.vel.z).multiplyScalar(0.7));
    // резкий поворот в момент броска закручивает снежок
    const spin = new THREE.Vector3(0, clamp(-this.curve, -7, 7) * 26, 0).addScaledVector(right, 14);
    this.balls.launch(from, v, r, this.dens, 0, true, null, spin);
    this.fx.sound?.('whoosh', null, 0.35 + this.charge * 0.5, 0.8 + this.charge * 0.5);
    this.kg = 0;
    this.dens = 300;
    this.charge = 0;
    this.charging = false;
    this.throwT = 0.24;
    this.thrown++;
    this.hands.punch(1);
    this.onEvent?.('throw');
  }

  /** Снежок становится зародышем кома. */
  private ballToGround() {
    const f = this.player.forward(v2).clone(), p = this.player.pos;
    const R = 0.15, need = (4 / 3) * Math.PI * R ** 3 * BALL_DENSITY - this.kg;
    let got = this.kg;
    const x = p.x + f.x * 0.85, z = p.z + f.z * 0.85;
    got += this.field.dig(x, z, 0.3, 0.3, Math.max(0, need));
    if (got < 1.6) return void this.toast?.('Мало снега — отойди к сугробу');
    const Rr = clamp(Math.cbrt((3 * got) / (4 * Math.PI * BALL_DENSITY)), 0.09, R);
    this.kg = 0;
    this.dens = 300;
    this.field.flushCollider();
    const b = this.bodies.create(new THREE.Vector3(x, this.field.height(x, z) + Rr * 0.95, z), Rr, true);
    this.fx.sound?.('place', b.curP, 0.6);
    this.onEvent?.('seed');
    this.glance = 0.7;
    this.seed = b;
    this.tool = 'roll';
    this.onEvent?.('tool', 'roll');
  }

  // ───────────────────────── 2. ком ─────────────────────────
  private nearBall() {
    let best: SnowBody | null = null, bs = 1e9;
    const p = this.player.pos, f = this.player.forward(v2);
    for (const b of this.bodies.list) {
      if (b.down || b.up || b.held || b.owner) continue;
      const dx = b.curP.x - p.x, dz = b.curP.z - p.z, d = Math.hypot(dx, dz);
      const gap = d - b.R;
      if (gap > 1.15 || Math.abs(b.curP.y - p.y) > 1.8) continue;
      const dot = (dx * f.x + dz * f.z) / (d || 1);
      if (dot < 0.45) continue;
      const s = gap + (1 - dot) * 1.5;
      if (s < bs) { bs = s; best = b; }
    }
    return best;
  }
  private rollTool(input: Input, _dt: number, active: boolean): Pose {
    const b = this.pushing && !this.pushing.dead && active && input.held('Mouse0') ? this.pushing : this.nearBall();
    this.pushing = null;
    if (active && b && input.held('Mouse0')) {
      this.pushing = b;
      return 'push';
    }
    if (active && !b && input.pressed('Mouse0')) this.ballToGround();
    return 'idle';
  }

  private seed: SnowBody | null = null;
  private lookToward(b: SnowBody, k: number, speed: number) {
    const p = this.player, e = p.eye(new THREE.Vector3());
    const want = Math.atan2(b.curP.y + b.R * 0.4 - e.y, Math.hypot(b.curP.x - e.x, b.curP.z - e.z)) * k;
    p.pitch = damp(p.pitch, want, speed, STEP);
  }

  /** Силы, которые прикладывает игрок. Вызывается на каждом шаге физики. */
  step(input: Input, active: boolean) {
    const p = this.player;
    p.maxSpeed = 99;
    p.speedMul = 1;
    for (const b of this.bodies.list) b.pushed = false;
    const b = this.pushing;
    if (b && !b.dead && active) {
      b.pushed = true;
      const f = p.forward(v1), m = b.mass;
      if (Math.abs(input.lookY) < 1e-4) this.lookToward(b, 0.55, 1.6);
      p.maxSpeed = clamp(3.1 - m / 190, 0.75, 3);
      const go = clamp(input.moveY, -0.2, 1);
      const gap = b.R + 0.5;
      const ex = p.pos.x + f.x * gap - b.curP.x, ez = p.pos.z + f.z * gap - b.curP.z;
      const v = b.body.linvel();
      const vx = f.x * go * p.maxSpeed * 1.08 + clamp(ex * 3.2, -1.6, 1.6), vz = f.z * go * p.maxSpeed * 1.08 + clamp(ez * 3.2, -1.6, 1.6);
      let Fx = (vx - v.x) * m * 7, Fz = (vz - v.z) * m * 7;
      const F = Math.hypot(Fx, Fz), lim = 420 + m * 1.7;
      if (F > lim) { Fx *= lim / F; Fz *= lim / F; }
      // толкаем ладонями чуть выше центра — ком катится, а не ползёт
      b.body.applyImpulseAtPoint({ x: Fx * STEP, y: 0, z: Fz * STEP }, { x: b.curP.x, y: b.curP.y + b.R * 0.42, z: b.curP.z }, true);
      if (b.R >= MAX_R - 0.002 && Math.random() < 0.004) this.toast?.('Больше уже не скатать: ком весит ' + Math.round(m) + ' кг');
    }
    if (this.glance > 0 && this.seed && !this.seed.dead) {
      this.glance -= STEP;
      this.lookToward(this.seed, 0.7, 6);
    }
    const c = this.carry;
    if (c) {
      if (c.dead) { this.carry = null; p.carrying = null; return; }
      p.speedMul = lerp(1, 0.42, saturate(c.mass / LIFT));
      const dir = this.cam.getWorldDirection(v1);
      const t = v2;
      if (this.place) {
        const L = this.place;
        t.copy(L.curP).setY(L.curP.y + (L.R + c.R) * 0.86 + 0.10);
      } else {
        t.copy(p.eye()).addScaledVector(p.forward(new THREE.Vector3()), 0.42 + c.R).setY(p.pos.y + 1.08 + dir.y * 0.75);
        t.y = Math.max(t.y, this.field.height(t.x, t.z) + c.R * 0.9);
      }
      const d = t.sub(c.curP).multiplyScalar(11);
      if (d.length() > 6.5) d.setLength(6.5);
      c.body.setLinvel(d, true);
      const w = c.body.angvel();
      c.body.setAngvel({ x: w.x * 0.8, y: w.y * 0.8, z: w.z * 0.8 }, true);
    }
  }

  private findPlace() {
    this.place = null;
    this.ghost.visible = false;
    const c = this.carry;
    if (!c) return;
    const p = this.player.pos, f = this.player.forward(v2);
    let bs = 1e9;
    for (const b of this.bodies.list) {
      if (b === c || b.up || b.dead || (b.owner as Snowman | null)?.team === 1 || b.R < c.R * 0.55 || b.stack().length >= 4) continue;
      const dx = b.curP.x - p.x, dz = b.curP.z - p.z, d = Math.hypot(dx, dz);
      if (d > 1.9 + b.R || b.curP.y - p.y > 2.3) continue;
      const dot = (dx * f.x + dz * f.z) / (d || 1);
      if (dot < 0.72) continue;
      const s = d + (1 - dot) * 4 - b.curP.y * 0.4;
      if (s < bs) { bs = s; this.place = b; }
    }
    if (this.place) {
      this.ghost.visible = true;
      this.ghost.scale.setScalar(c.R * 1.02);
      this.ghost.position.copy(this.place.mesh.position).setY(this.place.mesh.position.y + (this.place.R + c.R) * 0.86);
    }
  }

  // ───────────────────────── E ─────────────────────────
  interact() {
    if (this.carry) {
      const c = this.carry;
      if (this.place) {
        const low = this.place;
        this.release(c);
        this.bodies.link(low, c);
        this.fx.sound?.('place', c.curP, 1);
        this.fx.burst(low.curP.clone().setY(low.curP.y + low.R), new THREE.Vector3(0, 0.3, 0), { grains: 50, powder: 8, speed: 1.2, kg: 0.05, spread: c.R * 0.8 });
        this.onEvent?.('stack', low.stack());
      } else this.drop();
      return;
    }
    const range = SPOTS.range, p = this.player.pos;
    let b = this.hit && this.hit.t < 2.9 ? this.hit.body : this.nearBall();
    if (!b && Math.hypot(p.x - range.x, p.z - range.z) < 3.4 && this.yard.cansDown > 0) {
      this.yard.resetCans();
      this.fx.sound?.('pop', null, 0.8);
      return;
    }
    if (!b || b.owner) return;
    // поднимаем верхний ком башни
    while (b.up) b = b.up.upper;
    if (b.mass > LIFT) {
      this.toast?.(`${Math.round(b.mass)} кг не поднять. Такой ком годится в основание`);
      return;
    }
    if (b.down) this.bodies.unlink(b.down);
    this.carry = b;
    b.held = true;
    this.player.carrying = b;
    b.body.setGravityScale(0, true);
    b.collider.setCollisionGroups(groups(G.SNOW, G.STATIC));
    this.fx.sound?.('scoop', null, 0.8);
    this.kg = 0;
    this.charging = false;
    this.onEvent?.('lift');
  }
  private release(c: SnowBody) {
    c.held = false;
    c.body.setGravityScale(1, true);
    c.collider.setCollisionGroups(groups(G.SNOW, ALL));
    this.carry = null;
    this.player.carrying = null;
  }
  private drop() {
    const c = this.carry!;
    this.release(c);
    if (c.dead) return;
    c.body.setLinvel({ x: this.player.vel.x, y: 0, z: this.player.vel.z }, true);
  }

  /** Вдохнуть жизнь в готового снеговика. */
  enliven() {
    const b = this.hit?.body;
    if (!b || b.owner) return;
    const st = b.stack(), r = rate(st);
    if (!r.ready) return void this.toast?.('Не хватает: ' + r.missing.join(', '));
    this.men.awaken(st, r.score / 100);
    this.onEvent?.('alive', r);
  }

  // ───────────────────────── 3. лепка ─────────────────────────
  private sculptTool(input: Input, dt: number, active: boolean, _dir: THREE.Vector3): Pose {
    if (active && input.wheel) this.brush = clamp(this.brush * (input.wheel > 0 ? 0.86 : 1.16), 0.035, 0.3);
    const h = this.hit;
    const ok = h && h.t < 3;
    if (ok) {
      const n = h.point.clone().sub(h.body.mesh.position).normalize();
      this.ring.visible = true;
      this.ring.position.copy(h.point).addScaledVector(n, 0.012);
      this.ring.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
      this.ring.scale.setScalar(this.brush);
      const add = active && input.held('Mouse0'), cut = active && input.held('Mouse2'), smooth = active && input.held('KeyQ');
      (this.ring.material as THREE.MeshBasicMaterial).color.setHex(cut ? 0x2f8bff : smooth ? 0x35c79a : 0xff7a2f);
      this.sculptT -= dt;
      if ((add || cut || smooth) && this.sculptT <= 0) {
        this.sculptT = 0.03;
        this.hands.punch(1);
        const mode = smooth ? 0 : add ? 1 : -1;
        const dm = h.body.sculpt(h.local, this.brush, smooth ? 0.5 : 0.0042 + this.brush * 0.02, mode);
        if (mode === 1 && dm > 0) {
          // снег берём с земли вокруг
          const a = rand(6.28), c = h.body.root().curP, rr = h.body.root().R + rand(0.2, 0.7);
          this.field.dig(c.x + Math.cos(a) * rr, c.z + Math.sin(a) * rr, 0.2, 0.08, dm);
        }
        if (Math.random() < 0.4) {
          this.fx.sound?.(mode === -1 ? 'scoop' : 'squeak', h.point, 0.35, rand(0.8, 1.2));
          this.fx.burst(h.point, n, { grains: mode === -1 ? 9 : 3, powder: mode === -1 ? 1 : 0, speed: 0.7, kg: mode === -1 ? Math.min(0.2, -dm) : 0, spread: this.brush * 0.6 });
        }
        this.onEvent?.('sculpt');
      }
      return 'sculpt';
    }
    return 'idle';
  }

  // ───────────────────────── 4. лопата ─────────────────────────
  private shovelTool(input: Input, dt: number, active: boolean, dir: THREE.Vector3): Pose {
    this.hands.digT = damp(this.hands.digT, this.act === 'dig' && this.busy > 0.1 ? 1 : 0, 16, dt);
    const t = this.terrainHit, ok = this.terrainOk && t.distanceTo(this.cam.position) < 3.9;
    if (ok && active) {
      this.ring.visible = true;
      this.field.normal(t.x, t.z, v2, 0.2);
      this.ring.position.copy(t).addScaledVector(v2, 0.03);
      this.ring.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), v2);
      this.ring.scale.setScalar(0.27);
      (this.ring.material as THREE.MeshBasicMaterial).color.setHex(this.shovelKg > 0 ? 0xff7a2f : 0x2f8bff);
    }
    if (this.act === 'dig' && this.busy <= 0) this.act = '';
    if (!active || this.busy > 0) return 'shovel';
    if (input.held('Mouse0')) {
      if (this.shovelKg <= 0) {
        if (!ok) return 'shovel';
        this.act = 'dig';
        this.busy = 0.34;
        const got = this.field.dig(t.x, t.z, 0.27, 0.26, 10);
        this.shovelKg = got > 0.4 ? got : 0;
        this.fx.sound?.('scoop', t, 1);
        this.fx.burst(t, new THREE.Vector3(0, 1, 0), { grains: 40, powder: 7, speed: 1.3, kg: got * 0.03, spread: 0.2 });
      } else if (input.pressed('Mouse0') || ok) {
        this.act = 'dig';
        this.busy = 0.36;
        const kg = this.shovelKg;
        this.shovelKg = 0;
        this.fx.sound?.('poof', ok ? t : null, 0.9);
        if (ok) {
          this.field.add(t.x, t.z, kg * 0.95, 0.31, 0.6);
          this.fx.burst(t.clone().setY(t.y + 0.15), new THREE.Vector3(0, 0.4, 0), { grains: 70, powder: 14, speed: 1.4, kg: kg * 0.05, spread: 0.25 });
        } else {
          const from = this.cam.position.clone().addScaledVector(dir, 0.9).setY(this.cam.position.y - 0.3);
          for (let i = 0; i < 6; i++) this.fx.chunk(from.clone().add(new THREE.Vector3(rand(-0.12, 0.12), rand(-0.1, 0.1), rand(-0.12, 0.12))), dir.clone().multiplyScalar(rand(4.5, 7)).add(new THREE.Vector3(rand(-0.7, 0.7), rand(0.8, 2), rand(-0.7, 0.7))), kg / 7);
          this.fx.burst(from, dir, { grains: 90, powder: 16, speed: 5, kg: kg / 7, spread: 0.2 });
        }
        this.onEvent?.('shovel');
      }
    } else if (input.held('Mouse2') && ok) {
      this.act = 'dig';
      this.busy = 0.26;
      this.field.pack(t.x, t.z, 0.3, 0.86, 0.75);
      this.fx.sound?.('thud', t, 0.45);
      this.fx.burst(t, new THREE.Vector3(0, 1, 0), { grains: 10, powder: 2, speed: 0.7, kg: 0.005, spread: 0.2 });
    }
    return 'shovel';
  }

  // ───────────────────────── 5. украшения ─────────────────────────
  private decorTool(input: Input, _dt: number, active: boolean, _dir: THREE.Vector3): Pose {
    if (active && (input.pressed('KeyQ') || input.pressed('KeyR'))) {
      this.decorIdx = (this.decorIdx + (input.pressed('KeyQ') ? DECOR.length - 1 : 1)) % DECOR.length;
      this.fx.sound?.('tick', null, 0.8);
      this.onEvent?.('decorItem');
    }
    const def = DECOR[this.decorIdx];
    if (active && input.wheel) {
      if (input.held('ShiftLeft')) this.scale = clamp(this.scale * (input.wheel > 0 ? 0.92 : 1.087), 0.5, 1.9);
      else this.spin += Math.sign(input.wheel) * 0.26;
    }
    const h = this.hit;
    if (h && h.t < 3) {
      const b = h.body, dir = h.local.clone();
      const nW = dir.clone().applyQuaternion(b.curQ);
      const isHat = ['hat', 'bucket', 'santa'].includes(def.id);
      if (isHat && nW.y > 0.45) b.toLocalDir(v2.set(0, 1, 0), dir);
      if (def.id !== 'scarf') {
        if (this.ghostId !== def.id) {
          if (this.ghostItem) this.scene.remove(this.ghostItem);
          this.ghostItem = def.build();
          this.ghostId = def.id;
          this.scene.add(this.ghostItem);
        }
        const g = this.ghostItem!;
        g.visible = true;
        const n = dir.clone().applyQuaternion(b.curQ);
        let z = new THREE.Vector3(0, 1, 0).addScaledVector(n, -n.y);
        if (z.lengthSq() < 0.03) z = new THREE.Vector3(0.3, 0, 1).applyQuaternion(b.curQ).addScaledVector(n, -new THREE.Vector3(0.3, 0, 1).applyQuaternion(b.curQ).dot(n));
        z.normalize();
        g.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(n.clone().cross(z).normalize(), n, z)).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), this.spin));
        g.position.copy(b.mesh.position).addScaledVector(n, b.radiusAt(dir) - def.sink * this.scale + 0.004);
        g.scale.setScalar(this.scale);
      }
      if (active && input.pressed('Mouse0') && !(def.id === 'scarf' && b.decor.some((d) => d.id === 'scarf'))) {
        const d = this.decor.attach(b, def.id, dir, this.spin, this.scale);
        (b.owner as Snowman | null)?.addArm && def.id === 'arm' && (b.owner as Snowman).addArm(b, d);
        this.hands.punch(1);
        this.fx.sound?.('pop', h.point, 0.9, rand(0.9, 1.15));
        this.fx.burst(h.point, nW, { grains: 7, powder: 1, speed: 0.7, kg: 0.001, spread: 0.04 });
        this.onEvent?.('decor', b.stack());
      } else if (active && input.pressed('Mouse2') && b.decor.length) {
        let best = b.decor[0], bd = -2;
        for (const d of b.decor) {
          const q = d.id === 'scarf' ? 0.2 : d.dir.dot(h.local);
          if (q > bd) { bd = q; best = d; }
        }
        b.decor.splice(b.decor.indexOf(best), 1);
        this.decor.detach(b, best);
        this.fx.sound?.('pop', h.point, 0.7, 0.7);
      }
    }
    return 'item';
  }

  // ───────────────────────── подсказки ─────────────────────────
  private describe(active: boolean) {
    const P: Prompt[] = [];
    this.info = '';
    const h = this.hit && this.hit.t < 3 ? this.hit.body : null;
    const near = h ?? (this.tool === 'roll' ? this.nearBall() : null);
    if (this.carry) {
      P.push(['E', this.place ? 'Поставить сверху' : 'Положить']);
      this.info = ballInfo(this.carry);
    } else {
      if (this.tool === 'throw') {
        if (this.kg <= 0) P.push(['ЛКМ', 'Зачерпнуть и бросить'], ['ПКМ', 'Слепить плотнее']);
        else P.push(['ЛКМ', 'Замах'], ['ПКМ', 'Уплотнить'], ['R', 'Добавить снега'], ['F', 'Положить и катать']);
      } else if (this.tool === 'roll') P.push(['ЛКМ', near && !near.down && !near.up && !near.owner ? 'Толкать, держа W' : 'Начать новый ком']);
      else if (this.tool === 'sculpt') h ? P.push(['ЛКМ', 'Налепить'], ['ПКМ', 'Соскоблить'], ['Q', 'Загладить'], ['Колесо', 'Размер']) : P.push(['·', 'Наведи на ком или снеговика']);
      else if (this.tool === 'shovel') P.push(['ЛКМ', this.shovelKg > 0 ? 'Высыпать' : 'Копнуть'], ['ПКМ', 'Прихлопнуть']);
      else {
        if (h) P.push(['ЛКМ', DECOR[this.decorIdx].name], ['ПКМ', 'Снять'], ['Колесо', 'Повернуть']);
        else P.push(['·', 'Наведи на ком или снеговика']);
        P.push(['Q R', 'Другая вещь']);
      }
      if (near && !near.owner) {
        let top = near;
        while (top.up) top = top.up.upper;
        if (top.mass <= LIFT) P.push(['E', 'Поднять']);
        this.info = near.up || near.down ? '' : ballInfo(near);
        const st = near.stack();
        if (st.length > 1) {
          const r = rate(st);
          this.info = `Снеговик ${Math.round(r.mass)} кг, рост ${(r.height * 100).toFixed(0)} см`;
          if (r.ready) P.push(['G', 'Оживить']);
        }
      } else if (!h) {
        const r = SPOTS.range;
        if (Math.hypot(this.player.pos.x - r.x, this.player.pos.z - r.z) < 3.4 && this.yard.cansDown > 0) P.push(['E', 'Расставить банки']);
      }
    }
    this.prompts = active ? P : [];
  }
}

function ballInfo(b: SnowBody) {
  return `Ком ${b.mass < 10 ? b.mass.toFixed(1).replace('.', ',') : Math.round(b.mass)} кг, ${Math.round(b.R * 200)} см`;
}
export { decorDef, smoothstep };
