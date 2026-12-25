import * as THREE from 'three';
import { clamp, damp, angleDelta, rand, randSign, saturate, smoothstep } from '../core/util';
import type { Decor, SnowBodies, SnowBody } from '../snow/bodies';
import type { SnowField } from '../snow/field';
import type { Fx } from '../snow/fx';
import type { Projectiles } from '../snow/projectiles';
import { BOUND, iceMask } from '../world/terrain';
import type { DecorSystem } from './decor';

export type Kind = 'usual' | 'kid' | 'brute' | 'sniper';
interface Spec { R: number[]; tough: number; hop: number; every: [number, number]; ball: [number, number]; speed: number; err: number; hat: string | null; range: [number, number]; lob: number; score: number; name: string }
export const KINDS: Record<Kind, Spec> = {
  usual: { R: [0.42, 0.31, 0.22], tough: 1.6, hop: 1, every: [2.4, 4], ball: [0.06, 420], speed: 15.5, err: 0.055, hat: null, range: [6, 11], lob: 0.2, score: 100, name: 'Хулиган' },
  kid: { R: [0.29, 0.2], tough: 1.1, hop: 1.55, every: [1.7, 2.8], ball: [0.05, 380], speed: 14, err: 0.075, hat: 'santa', range: [4, 8], lob: 0.05, score: 80, name: 'Шустрик' },
  brute: { R: [0.62, 0.46, 0.31], tough: 2.7, hop: 0.75, every: [3, 4.6], ball: [0.115, 380], speed: 14.5, err: 0.06, hat: 'bucket', range: [5, 10], lob: 0.35, score: 250, name: 'Громила' },
  sniper: { R: [0.38, 0.28, 0.2], tough: 1.3, hop: 0.9, every: [3.2, 4.8], ball: [0.05, 640], speed: 21, err: 0.022, hat: 'hat', range: [11, 17], lob: 0, score: 180, name: 'Снайпер' },
};

export interface Target { pos: THREE.Vector3; vel: THREE.Vector3; aimY: number }

/** Живой снеговик: прыгает, держит равновесие, целится с упреждением. */
export class Snowman {
  parts: SnowBody[];
  team: number;
  kind: Kind;
  alive = true;
  rising = 0;
  hopT = rand(0.4, 1.2);
  throwT: number;
  wind = 0; // замах
  arms: { d: Decor; b: SnowBody; base: THREE.Quaternion; f: THREE.Quaternion; side: number }[] = [];
  /** Поворот «лицом вперёд, макушкой вверх» в момент рождения: у скатанных комьев оси произвольные. */
  private face = new THREE.Quaternion();
  frame = new THREE.Quaternion();
  strafe = randSign();
  tilt = 0;
  tiltT = 0;
  goal: THREE.Vector3 | null = null;
  want: THREE.Vector3 | null = null;
  stun = 0;
  maxMass: number;
  born = 0;
  lob = false;

  constructor(public spec: Spec, kind: Kind, team: number, parts: SnowBody[]) {
    this.kind = kind;
    this.team = team;
    this.parts = parts;
    this.throwT = rand(...spec.every) + 0.6;
    this.maxMass = parts.reduce((s, p) => s + p.mass, 0);
    const head = parts[parts.length - 1], nose = head.decor.find((d) => d.id === 'carrot');
    const n = nose ? nose.dir.clone().applyQuaternion(head.curQ) : new THREE.Vector3(0, 0, 1).applyQuaternion(parts[0].curQ);
    this.face.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(n.x, n.z));
    this.frame.copy(this.local(parts[0]));
    for (const p of parts) {
      p.owner = this;
      p.team = team;
      p.canAccrete = false;
      for (const d of p.decor) if (d.id === 'arm') this.addArm(p, d);
    }
  }
  /** Канонические оси снеговика в локальных осях кома. */
  private local(b: SnowBody) {
    return b.curQ.clone().invert().multiply(this.face);
  }
  addArm(b: SnowBody, d: Decor) {
    const f = this.local(b);
    this.arms.push({ d, b, base: d.obj.quaternion.clone(), f, side: Math.sign(d.dir.clone().applyQuaternion(f.clone().invert()).x) || 1 });
  }
  get base() { return this.parts[0]; }
  get head() { return this.parts[this.parts.length - 1]; }
  get pos() { return this.base.curP; }
  get health() {
    return saturate(this.parts.filter((p) => !p.dead).reduce((s, p) => s + p.mass * (0.4 + 0.6 * Math.max(0, p.integrity)), 0) / this.maxMass);
  }
}

export class Snowmen {
  list: Snowman[] = [];
  onDefeat: ((s: Snowman, byPlayer: boolean) => void) | null = null;
  private lastBy = 0;

  constructor(private field: SnowField, private bodies: SnowBodies, private decor: DecorSystem, private balls: Projectiles, private fx: Fx) {}

  /** Лицо, руки и шапка. Перёд снеговика — локальная +Z. */
  dress(parts: SnowBody[], hat: string | null, evil: boolean, scarf = true) {
    const head = parts[parts.length - 1], torso = parts.length > 2 ? parts[1] : parts[0];
    const k = head.R / 0.22;
    const D = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z).normalize();
    this.decor.attach(head, 'carrot', D(0, 0.02, 1), 0, clamp(k * 0.85, 0.6, 1.3));
    for (const s of [-1, 1]) this.decor.attach(head, 'eye', D(s * 0.33, 0.33, 0.9), 0, k * 1.15);
    this.decor.attach(head, 'mouth', D(0, -0.36, 0.92), evil ? Math.PI : 0, k);
    if (hat) this.decor.attach(head, hat, D(0, 1, hat === 'santa' ? 0 : -0.12), rand(-0.6, 0.6), k * 1.05);
    for (const s of [-1, 1]) this.decor.attach(torso, 'arm', D(s, 0.42, 0.12), 0, clamp(torso.R / 0.31, 0.65, 1.4));
    for (let i = 0; i < 3 && parts.length > 2; i++) this.decor.attach(torso, 'eye', D(0, 0.45 - i * 0.42, 1), 0, k * 1.1);
    if (scarf) this.decor.attach(head, 'scarf', D(0, -1, 0));
    if (evil) {
      // сердитые брови-веточки
      for (const s of [-1, 1]) {
        const b = this.decor.attach(head, 'arm', D(s * 0.30, 0.50, 0.86), 0, 0.17 * k);
        b.obj.quaternion.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 0)));
        b.obj.rotation.set(0, 0, 0);
        const n = b.dir.clone(), t = new THREE.Vector3(-s, -0.55, 0).addScaledVector(n, -new THREE.Vector3(-s, -0.55, 0).dot(n)).normalize();
        b.obj.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), t);
        b.sink = -0.004;
        b.dir.set(s * 0.42, 0.52, 0.80).normalize();
        head.reseatDecor();
      }
    }
  }

  /** Хулиган вылезает из сугроба. */
  spawn(kind: Kind, x: number, z: number, team = 1) {
    const sp = KINDS[kind], parts: SnowBody[] = [];
    let y = this.field.height(x, z) + sp.R[0] * 0.85;
    sp.R.forEach((R, i) => {
      if (i) y += (sp.R[i - 1] + R) * 0.86;
      const b = this.bodies.create(new THREE.Vector3(x, y, z), R, kind === 'brute');
      b.toughness = sp.tough;
      parts.push(b);
      if (i) this.bodies.link(parts[i - 1], b, true, true);
    });
    this.dress(parts, sp.hat ?? (Math.random() < 0.35 ? 'hat' : null), team === 1, kind !== 'sniper');
    const s = new Snowman(sp, kind, team, parts);
    s.rising = 1;
    this.list.push(s);
    const at = new THREE.Vector3(x, this.field.height(x, z), z);
    this.field.crater(x, z, sp.R[0] * 1.5, 0.12);
    this.fx.burst(at, new THREE.Vector3(0, 1, 0), { grains: 240, powder: 40, speed: 3, kg: 3, spread: sp.R[0] });
    this.fx.sound?.('shatter', at, 0.7);
    return s;
  }

  /** Оживить снеговика, которого слепил игрок. */
  awaken(parts: SnowBody[], quality: number) {
    const spec: Spec = { ...KINDS.usual, tough: 1.3 + quality, err: 0.06 - quality * 0.04, every: [2.1 - quality * 0.6, 3.2 - quality], speed: 16 + quality * 5, ball: [0.055 + parts[0].R * 0.03, 480], score: 0, name: 'Друг' };
    const s = new Snowman(spec, 'usual', 0, parts);
    for (const p of parts) p.toughness = spec.tough;
    this.list.push(s);
    this.fx.sound?.('chime', parts[0].curP, 1);
    for (const p of parts) this.fx.burst(p.curP, new THREE.Vector3(0, 1, 0), { grains: 40, powder: 12, speed: 1.6, kg: 0.05, spread: p.R });
    return s;
  }

  noteHit(by: number) {
    this.lastBy = by;
  }

  step(dt: number, player: Target | null, focus: THREE.Vector3, playful: () => THREE.Vector3 | null) {
    for (const s of [...this.list]) {
      s.born += dt;
      const parts = s.parts.filter((p) => !p.dead);
      const base = s.base;
      // без основания или без головы снеговик рассыпается
      if (base.dead || (s.parts.length > 1 && (!base.up || s.head.dead || !s.head.down))) {
        this.defeat(s, parts);
        continue;
      }
      const rb = base.body, q = base.curQ.clone().multiply(s.frame), p = base.curP, v = rb.linvel(), w = rb.angvel();
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
      s.tilt = Math.acos(clamp(up.y, -1, 1));
      s.tiltT = s.tilt > 1.05 ? s.tiltT + dt : 0;
      if (s.tiltT > 1.3) {
        this.defeat(s, parts);
        continue;
      }
      s.stun = Math.max(0, s.stun - dt);

      // цель
      const foe = this.pick(s, player);
      const stackM = base.stackMass();
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
      const yaw = Math.atan2(fwd.x, fwd.z);
      let face = yaw, dist = 99;
      const fun = !foe && s.team === 0 ? playful() : null;
      const look = foe?.pos ?? fun ?? (s.team === 0 ? focus : null);
      if (look) {
        face = Math.atan2(look.x - p.x, look.z - p.z);
        dist = Math.hypot(look.x - p.x, look.z - p.z);
      }

      // равновесие: момент сил возвращает башню к вертикали, но не бесконечный
      const I = 0.5 * stackM * (base.R * 2.2) ** 2;
      const err = angleDelta(yaw, face);
      const axis = new THREE.Vector3().crossVectors(up, new THREE.Vector3(0, 1, 0));
      const kp = s.stun > 0 ? 9 : 34, kd = 7;
      const lim = I * 30;
      const T = new THREE.Vector3(axis.x * kp - w.x * kd, clamp(err * 9, -8, 8) - w.y * 4.5, axis.z * kp - w.z * kd).multiplyScalar(I);
      if (T.length() > lim) T.setLength(lim);
      rb.applyTorqueImpulse({ x: T.x * dt, y: T.y * dt, z: T.z * dt }, true);

      // прыжки
      const grounded = p.y - base.R < this.field.height(p.x, p.z) + 0.05;
      s.hopT -= dt;
      if (grounded) {
        const f = Math.exp(-dt * 7);
        rb.setLinvel({ x: v.x * f, y: v.y, z: v.z * f }, true);
      }
      if (s.hopT <= 0 && grounded && s.tilt < 0.4 && s.stun <= 0 && s.wind <= 0) {
        const dir = new THREE.Vector3();
        const [r0, r1] = s.team === 0 && !foe && !fun ? [2.6, 5] : s.spec.range;
        if (look) {
          const to = new THREE.Vector3(look.x - p.x, 0, look.z - p.z).normalize();
          const sd = new THREE.Vector3(to.z, 0, -to.x).multiplyScalar(s.strafe);
          if (dist > r1) dir.copy(to).addScaledVector(sd, 0.35);
          else if (dist < r0) dir.copy(to).negate().addScaledVector(sd, 0.6);
          else if (foe) dir.copy(sd).addScaledVector(to, rand(-0.3, 0.3));
          if (Math.random() < 0.22) s.strafe *= -1;
        }
        // не прыгаем на лёд, друг на друга и за ограду
        for (const o of this.list) if (o !== s) {
          const dx = p.x - o.pos.x, dz = p.z - o.pos.z, d = Math.hypot(dx, dz);
          if (d < 2.6 && d > 0.01) dir.add(new THREE.Vector3(dx / d, 0, dz / d).multiplyScalar(1.4 * (1 - d / 2.6)));
        }
        const nx = p.x + dir.x * 1.6, nz = p.z + dir.z * 1.6;
        if (Math.abs(nx) > BOUND - 2 || Math.abs(nz) > BOUND - 2 || iceMask(nx, nz) > 0.3) {
          dir.set(-p.x, 0, -p.z).normalize();
          s.strafe *= -1;
        }
        if (dir.lengthSq() > 0.02) {
          dir.normalize();
          const k = s.spec.hop, V = 1.75 * k, U = 2.35 + rand(0.35);
          for (const b of parts) b.body.applyImpulse({ x: dir.x * V * b.mass, y: U * b.mass, z: dir.z * V * b.mass }, true);
          this.fx.sound?.('thud', p, 0.3 * clamp(stackM / 90, 0.5, 1.6));
          this.fx.burst(new THREE.Vector3(p.x, p.y - base.R * 0.8, p.z), new THREE.Vector3(-dir.x * 0.5, 0.5, -dir.z * 0.5), { grains: 16, powder: 4, speed: 1.3, kg: 0.04, spread: base.R * 0.7 });
          s.hopT = rand(0.75, 1.5) / k + (foe && dist < r1 ? rand(0.2, 0.9) : 0);
        } else s.hopT = 0.5;
      }

      // бросок
      const aim = foe ?? (fun ? { pos: fun, vel: new THREE.Vector3(), aimY: 0 } : null);
      s.throwT -= dt;
      const hasArm = s.arms.some((a) => a.b.decor.includes(a.d) && !a.b.dead);
      if (aim && s.throwT <= 0 && s.wind <= 0 && s.stun <= 0 && s.tilt < 0.35 && hasArm && dist < s.spec.range[1] + 7 && Math.abs(err) < 0.5) {
        s.wind = 0.001;
        s.lob = Math.random() < s.spec.lob;
      }
      if (s.wind > 0) {
        s.wind += dt / 0.55;
        if (s.wind >= 1) {
          s.wind = 0;
          s.throwT = rand(...s.spec.every) * (foe ? 1 : 1.8);
          if (aim) this.throwAt(s, aim, dist);
        }
      }
      this.poseArms(s, dt);
    }
  }

  private pick(s: Snowman, player: Target | null): Target | null {
    let best: Target | null = null, bd = 1e9;
    if (s.team === 1 && player) {
      best = player;
      bd = player.pos.distanceTo(s.pos);
    }
    for (const o of this.list) {
      if (o.team === s.team || o.base.dead) continue;
      const d = o.pos.distanceTo(s.pos) * (s.team === 1 ? 1.25 : 1);
      if (d < bd) {
        bd = d;
        const v = o.base.body.linvel();
        best = { pos: o.pos, vel: new THREE.Vector3(v.x, 0, v.z), aimY: o.parts.length > 1 ? o.parts[1].curP.y - o.pos.y : 0 };
      }
    }
    return best;
  }

  private throwAt(s: Snowman, t: Target, dist: number) {
    const arm = s.arms.find((a) => a.b.decor.includes(a.d) && !a.b.dead);
    if (!arm) return;
    const from = new THREE.Vector3(0, 0.62, 0).applyMatrix4(arm.d.obj.matrixWorld);
    if (!Number.isFinite(from.x)) return;
    const fl = dist / (s.spec.speed * 0.9);
    const to = t.pos.clone().addScaledVector(t.vel, fl * rand(0.5, 1.05));
    to.y += t.aimY;
    const [r, dens] = s.spec.ball;
    const v = this.balls.aim(from, to, s.spec.speed * (s.lob ? 0.86 : 1), r, dens, s.lob);
    const e = s.spec.err;
    v.x += rand(-e, e) * v.length();
    v.y += rand(-e, e) * v.length() * 0.6;
    v.z += rand(-e, e) * v.length();
    this.balls.launch(from, v, r * rand(0.92, 1.1), dens, s.team, false, arm.b);
    this.fx.sound?.('whoosh', from, 0.7, rand(0.85, 1.15));
    arm.b.body.applyImpulse({ x: -v.x * 0.5, y: 0, z: -v.z * 0.5 }, true);
  }

  private poseArms(s: Snowman, dt: number) {
    const k = s.wind > 0 ? smoothstep(0, 0.65, s.wind) - smoothstep(0.78, 1, s.wind) * 1.7 : 0;
    s.arms.forEach((a, i) => {
      if (a.b.dead) return;
      const swing = i === 0 ? k * 1.25 : -k * 0.35;
      const idle = Math.sin(s.born * 2.4 + i * 2) * 0.06;
      const turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -swing).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), idle + (i === 0 ? k * 0.4 * -a.side : 0)));
      const q = a.f.clone().multiply(turn).multiply(a.f.clone().invert()).multiply(a.base);
      a.d.obj.quaternion.slerp(q, 1 - Math.exp(-22 * dt));
    });
  }

  private defeat(s: Snowman, parts: SnowBody[]) {
    s.alive = false;
    this.list.splice(this.list.indexOf(s), 1);
    for (const p of parts) {
      p.owner = null;
      if (s.team === 1 && !p.dead) this.bodies.shatter(p, new THREE.Vector3(0, 0.5, 0), 0.9, this.lastBy);
      else p.canAccrete = true;
    }
    this.onDefeat?.(s, this.lastBy === 1);
  }

  clear(team?: number) {
    for (const s of [...this.list]) {
      if (team !== undefined && s.team !== team) continue;
      this.list.splice(this.list.indexOf(s), 1);
      for (const p of s.parts) if (!p.dead) this.bodies.remove(p);
    }
  }
  count(team: number) {
    return this.list.reduce((n, s) => n + (s.team === team ? 1 : 0), 0);
  }
}
export { damp };
