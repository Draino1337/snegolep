import * as THREE from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { ALL, G, GRAVITY, RAPIER, groups, setTag, clearTag, world } from '../core/physics';
import { clamp, lerp, noise3, rand, saturate, smoothstep } from '../core/util';
import type { SnowField } from './field';
import type { Fx } from './fx';
import { makeSnowMaterial } from './material';

/** Геодезическая сфера: общие направления, индексы и соседи для всех комьев. */
class Geodesic {
  dirs: Float32Array;
  index: Uint32Array;
  nbr: Int32Array;
  count: number;
  constructor(detail: number) {
    let g: THREE.BufferGeometry = new THREE.IcosahedronGeometry(1, detail);
    g.deleteAttribute('uv');
    g.deleteAttribute('normal');
    g = mergeVertices(g, 1e-5);
    this.dirs = new Float32Array(g.attributes.position.array);
    this.index = new Uint32Array(g.index!.array);
    this.count = this.dirs.length / 3;
    this.nbr = new Int32Array(this.count * 6).fill(-1);
    const add = (a: number, b: number) => {
      for (let i = a * 6; i < a * 6 + 6; i++) {
        if (this.nbr[i] === b) return;
        if (this.nbr[i] < 0) return void (this.nbr[i] = b);
      }
    };
    for (let i = 0; i < this.index.length; i += 3) {
      const [a, b, c] = [this.index[i], this.index[i + 1], this.index[i + 2]];
      add(a, b); add(a, c); add(b, a); add(b, c); add(c, a); add(c, b);
    }
  }
  /** Ближайшая вершина к направлению: подъём по соседям. */
  nearest(x: number, y: number, z: number, start = 0) {
    const d = this.dirs, nb = this.nbr;
    let cur = start, best = d[cur * 3] * x + d[cur * 3 + 1] * y + d[cur * 3 + 2] * z;
    for (;;) {
      let next = -1;
      for (let i = cur * 6; i < cur * 6 + 6; i++) {
        const n = nb[i];
        if (n < 0) break;
        const q = d[n * 3] * x + d[n * 3 + 1] * y + d[n * 3 + 2] * z;
        if (q > best) { best = q; next = n; }
      }
      if (next < 0) return cur;
      cur = next;
    }
  }
}
export const GEO_HI = new Geodesic(31);
export const GEO_LO = new Geodesic(17);

const v1 = new THREE.Vector3(), v2 = new THREE.Vector3(), v3 = new THREE.Vector3();
const q1 = new THREE.Quaternion();

export interface Decor {
  id: string;
  obj: THREE.Object3D;
  dir: THREE.Vector3; // направление от центра кома (локально)
  sink: number;
  mass: number;
}
export interface Link {
  joint: RAPIER.ImpulseJoint;
  lower: SnowBody;
  upper: SnowBody;
  rel: THREE.Vector3;
  strength: number;
  maxStrength: number;
}

export const BALL_DENSITY = 420; // кг/м³ укатанного кома
export const MAX_R = 0.85;
let uid = 1;

export class SnowBody {
  id = uid++;
  rad: Float32Array;
  mesh: THREE.Mesh;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  mass: number;
  R: number;
  maxR: number;
  integrity = 1;
  toughness = 1;
  down: Link | null = null; // связь с нижним комом
  up: Link | null = null; // связь с верхним
  decor: Decor[] = [];
  held = false;
  pushed = false;
  canAccrete = true;
  owner: unknown = null; // мозг снеговика
  team = 0;
  dead = false;
  geomDirty = true;
  prevP = new THREE.Vector3();
  curP = new THREE.Vector3();
  prevQ = new THREE.Quaternion();
  curQ = new THREE.Quaternion();
  lastV = new THREE.Vector3();
  age = 0;
  contactArea = 0;
  /** Якорь статического трения: где и как ком улёгся в свою лунку. */
  restQ: THREE.Quaternion | null = null;
  restP = new THREE.Vector3();
  rollSpeed = 0;
  private pos: Float32Array;
  private nor: Float32Array;
  private colR = 0;
  private hint = 0;

  constructor(readonly geo: Geodesic, p: THREE.Vector3, R: number, material: THREE.Material, seed = Math.random() * 100) {
    const n = geo.count;
    this.rad = new Float32Array(n);
    this.pos = new Float32Array(n * 3);
    this.nor = new Float32Array(n * 3);
    const d = geo.dirs;
    for (let i = 0; i < n; i++) {
      const x = d[i * 3], y = d[i * 3 + 1], z = d[i * 3 + 2];
      this.rad[i] = R * (1 + 0.03 * noise3(x * 1.8 + seed, y * 1.8, z * 1.8) + 0.018 * noise3(x * 5, y * 5 + seed, z * 5) + 0.007 * noise3(x * 13, y * 13, z * 13 + seed));
    }
    this.R = this.maxR = R;
    this.mass = 0;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('normal', new THREE.BufferAttribute(this.nor, 3).setUsage(THREE.DynamicDrawUsage));
    g.setIndex(new THREE.BufferAttribute(geo.index, 1));
    this.mesh = new THREE.Mesh(g, material);
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    this.body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(p.x, p.y, p.z).setAngularDamping(0.35).setLinearDamping(0.02).setCcdEnabled(true),
    );
    this.collider = world.createCollider(
      RAPIER.ColliderDesc.ball(R).setFriction(0.8).setRestitution(0.02).setCollisionGroups(groups(G.SNOW, ALL)),
      this.body,
    );
    setTag(this.collider, { kind: 'snow', ref: this });
    this.remeasure();
    this.mass = this.volume * BALL_DENSITY;
    this.syncCollider(true);
    this.curP.copy(p);
    this.prevP.copy(p);
  }

  volume = 0;
  get density() {
    return this.mass / this.volume;
  }

  remeasure() {
    let s = 0, m = 0;
    const r = this.rad;
    for (let i = 0; i < r.length; i++) {
      s += r[i] * r[i] * r[i];
      if (r[i] > m) m = r[i];
    }
    this.volume = ((4 * Math.PI) / 3) * (s / r.length);
    this.R = Math.cbrt(s / r.length);
    this.maxR = m;
  }
  syncCollider(force = false) {
    if (!force && Math.abs(this.R - this.colR) < 0.0015) return;
    this.colR = this.R;
    this.collider.setRadius(this.R * 0.985);
    this.collider.setMass(Math.max(0.05, this.mass));
    // иначе до ближайшего шага тело живёт со старой массой и улетает от импульсов
    this.body.recomputeMassPropertiesFromColliders();
  }

  /** Масса всей башни, которую держит этот ком. */
  stackMass(): number {
    let m = this.mass, u = this.up;
    while (u) {
      m += u.upper.mass;
      u = u.upper.up;
    }
    return m;
  }
  root(): SnowBody {
    let b: SnowBody = this;
    while (b.down) b = b.down.lower;
    return b;
  }
  stack(): SnowBody[] {
    const out: SnowBody[] = [];
    let b: SnowBody | undefined = this.root();
    while (b) {
      out.push(b);
      b = b.up?.upper;
    }
    return out;
  }

  toLocalDir(w: THREE.Vector3, out: THREE.Vector3) {
    return out.copy(w).applyQuaternion(q1.copy(this.curQ).invert());
  }
  /** Радиус поверхности в локальном направлении (единичный вектор). */
  radiusAt(l: THREE.Vector3) {
    this.hint = this.geo.nearest(l.x, l.y, l.z, this.hint);
    return this.rad[this.hint];
  }
  surfacePoint(wdir: THREE.Vector3, out: THREE.Vector3) {
    const r = this.radiusAt(this.toLocalDir(wdir, v3));
    return out.copy(this.curP).addScaledVector(wdir, r);
  }

  /** Налипание снега вокруг локального направления. Толщина слоя следует из массы. */
  deposit(l: THREE.Vector3, kg: number, cosA: number, even = 7) {
    const d = this.geo.dirs, r = this.rad, n = this.geo.count;
    let sum = 0;
    const inv = 1 / (1 - cosA);
    for (let i = 0; i < n; i++) {
      const q = d[i * 3] * l.x + d[i * 3 + 1] * l.y + d[i * 3 + 2] * l.z;
      if (q <= cosA) continue;
      const w = Math.min(1, (q - cosA) * inv * 1.8) * clamp(1 + ((this.R - r[i]) / this.R) * even, 0.06, 3);
      sum += w * r[i] * r[i];
    }
    if (sum <= 0) return;
    const k = kg / BALL_DENSITY / ((sum * 4 * Math.PI) / n);
    for (let i = 0; i < n; i++) {
      const x = d[i * 3], y = d[i * 3 + 1], z = d[i * 3 + 2];
      const q = x * l.x + y * l.y + z * l.z;
      if (q <= cosA) continue;
      const w = Math.min(1, (q - cosA) * inv * 1.8) * clamp(1 + ((this.R - r[i]) / this.R) * even, 0.06, 3);
      // комковатость: снег липнет клочьями
      r[i] += w * k * (1 + 0.55 * noise3(x * 9 + this.mass * 0.02, y * 9, z * 9));
    }
    this.mass += kg;
    this.remeasure();
    // Ладони подправляют ком: без этого при качении по прямой он вырождается в рулон
    // с воронками на торцах. Объём сохраняем.
    if (even > 0) {
      const V = this.volume, f = Math.min(0.25, (kg / this.mass) * 2.8);
      for (let i = 0; i < n; i++) r[i] += (this.R - r[i]) * f;
      this.remeasure();
      const s = Math.cbrt(V / this.volume);
      for (let i = 0; i < n; i++) r[i] *= s;
      this.remeasure();
    }
    this.geomDirty = true;
  }

  /** Вмятина. Возвращает выбитую массу, кг. */
  dent(l: THREE.Vector3, depth: number, radius: number, rim = 0.25) {
    const d = this.geo.dirs, r = this.rad, n = this.geo.count;
    const v0 = this.volume, cosA = Math.cos(Math.min(1.4, (radius * 1.7) / this.R));
    for (let i = 0; i < n; i++) {
      const q = d[i * 3] * l.x + d[i * 3 + 1] * l.y + d[i * 3 + 2] * l.z;
      if (q < cosA) continue;
      const s = (Math.acos(Math.min(1, q)) * this.R) / radius;
      if (s < 1) r[i] = Math.max(this.R * 0.35, r[i] - depth * (1 - s * s) * (0.85 + 0.3 * noise3(d[i * 3] * 22, d[i * 3 + 1] * 22, d[i * 3 + 2] * 22)));
      else r[i] += depth * rim * Math.max(0, 1 - Math.abs(s - 1.25) / 0.45) * 0.5;
    }
    const dens = this.mass / v0;
    this.remeasure();
    const lost = Math.max(0, (v0 - this.volume) * dens);
    this.mass = Math.max(0.1, this.mass - lost);
    this.geomDirty = true;
    this.syncCollider();
    return lost;
  }

  /** Лепка кистью. mode: 1 — налепить, -1 — соскоблить, 0 — загладить. Возвращает изменение массы. */
  sculpt(l: THREE.Vector3, brush: number, amount: number, mode: number) {
    const d = this.geo.dirs, r = this.rad, n = this.geo.count, nb = this.geo.nbr;
    const v0 = this.volume, cosA = Math.cos(Math.min(1.5, brush / this.R));
    if (mode === 0) {
      const src = r.slice();
      for (let i = 0; i < n; i++) {
        const q = d[i * 3] * l.x + d[i * 3 + 1] * l.y + d[i * 3 + 2] * l.z;
        if (q < cosA) continue;
        let s = 0, c = 0;
        for (let k = i * 6; k < i * 6 + 6 && nb[k] >= 0; k++) { s += src[nb[k]]; c++; }
        r[i] = lerp(src[i], s / c, saturate(amount * 1.6 * smoothstep(cosA, 1, q) + amount * 0.3));
      }
    } else {
      for (let i = 0; i < n; i++) {
        const q = d[i * 3] * l.x + d[i * 3 + 1] * l.y + d[i * 3 + 2] * l.z;
        if (q < cosA) continue;
        const s = (Math.acos(Math.min(1, q)) * this.R) / brush;
        const w = (1 - s * s) ** 2;
        r[i] = clamp(r[i] + mode * amount * w * (1 + 0.25 * noise3(d[i * 3] * 16, d[i * 3 + 1] * 16, d[i * 3 + 2] * 16)), this.R * 0.35, this.R * 1.75);
      }
    }
    this.remeasure();
    const dm = (this.volume - v0) * BALL_DENSITY;
    this.mass = Math.max(0.5, this.mass + dm);
    this.geomDirty = true;
    this.syncCollider();
    this.reseatDecor();
    return dm;
  }

  /** «Шов» между комьями: валик снега по линии касания. */
  seam(l: THREE.Vector3, ringCos: number, h: number) {
    const d = this.geo.dirs, r = this.rad;
    for (let i = 0; i < r.length; i++) {
      const q = d[i * 3] * l.x + d[i * 3 + 1] * l.y + d[i * 3 + 2] * l.z;
      const a = (Math.acos(clamp(q, -1, 1)) - Math.acos(ringCos)) / 0.17;
      r[i] += h * Math.exp(-a * a) * (0.8 + 0.5 * noise3(d[i * 3] * 7, d[i * 3 + 1] * 7, d[i * 3 + 2] * 7));
    }
    this.remeasure();
    this.geomDirty = true;
  }

  reseatDecor() {
    for (const c of this.decor) c.obj.position.copy(c.dir).multiplyScalar(this.radiusAt(c.dir) - c.sink);
  }

  rebuildGeometry() {
    this.geomDirty = false;
    const { rad, pos, nor } = this, d = this.geo.dirs, ix = this.geo.index;
    for (let i = 0, p = 0; i < rad.length; i++, p += 3) {
      const r = rad[i];
      pos[p] = d[p] * r;
      pos[p + 1] = d[p + 1] * r;
      pos[p + 2] = d[p + 2] * r;
    }
    nor.fill(0);
    for (let i = 0; i < ix.length; i += 3) {
      const a = ix[i] * 3, b = ix[i + 1] * 3, c = ix[i + 2] * 3;
      const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
      const wx = pos[c] - pos[a], wy = pos[c + 1] - pos[a + 1], wz = pos[c + 2] - pos[a + 2];
      const x = uy * wz - uz * wy, y = uz * wx - ux * wz, z = ux * wy - uy * wx;
      nor[a] += x; nor[a + 1] += y; nor[a + 2] += z;
      nor[b] += x; nor[b + 1] += y; nor[b + 2] += z;
      nor[c] += x; nor[c + 1] += y; nor[c + 2] += z;
    }
    for (let p = 0; p < nor.length; p += 3) {
      const l = 1 / (Math.hypot(nor[p], nor[p + 1], nor[p + 2]) || 1);
      nor[p] *= l; nor[p + 1] *= l; nor[p + 2] *= l;
    }
    const g = this.mesh.geometry;
    g.attributes.position.needsUpdate = true;
    g.attributes.normal.needsUpdate = true;
    if (!g.boundingSphere) g.boundingSphere = new THREE.Sphere();
    g.boundingSphere.radius = this.maxR * 1.05;
  }
}

export interface RayHit {
  body: SnowBody;
  t: number;
  point: THREE.Vector3;
  local: THREE.Vector3;
}

export class SnowBodies {
  list: SnowBody[] = [];
  material = makeSnowMaterial({ mode: 'object', pack: 0.42 });
  temperature = -2;
  onShatter: ((b: SnowBody, by: number) => void) | null = null;
  onDecorDrop: ((d: Decor, b: SnowBody, vel: THREE.Vector3) => void) | null = null;
  onRoll: ((speed: number, mass: number) => void) | null = null;

  constructor(private scene: THREE.Scene, private field: SnowField, private fx: Fx) {}

  /** Липкость снега: в мороз порошок не держится, около нуля лепится лучше всего. */
  get stickiness() {
    return lerp(0.12, 1, smoothstep(-17, -3, this.temperature));
  }

  create(p: THREE.Vector3, R: number, hi = true) {
    const b = new SnowBody(hi ? GEO_HI : GEO_LO, p, R, this.material);
    this.list.push(b);
    this.scene.add(b.mesh);
    b.rebuildGeometry();
    b.mesh.position.copy(p);
    return b;
  }

  remove(b: SnowBody) {
    if (b.dead) return;
    b.dead = true;
    if (b.up) this.unlink(b.up);
    if (b.down) this.unlink(b.down);
    clearTag(b.collider);
    world.removeRigidBody(b.body);
    this.scene.remove(b.mesh);
    b.mesh.geometry.dispose();
    this.list.splice(this.list.indexOf(b), 1);
  }

  clear() {
    for (const b of [...this.list]) this.remove(b);
  }

  /** Поставить верхний ком на нижний и «приморозить». */
  link(lower: SnowBody, upper: SnowBody, snap = true, seam = true) {
    const top = v1.set(0, 1, 0);
    const rl = lower.radiusAt(lower.toLocalDir(top, v2));
    const ru = upper.radiusAt(upper.toLocalDir(v3.set(0, -1, 0), v2));
    const dist = (rl + ru) * 0.86;
    if (snap) {
      const p = lower.body.translation();
      upper.body.setTranslation({ x: p.x, y: p.y + dist, z: p.z }, true);
      upper.curP.set(p.x, p.y + dist, p.z);
      upper.prevP.copy(upper.curP);
      const v = lower.body.linvel();
      upper.body.setLinvel(v, true);
      upper.body.setAngvel(lower.body.angvel(), true);
    }
    const lp = lower.curP.copy(lower.body.translation() as THREE.Vector3), up = upper.curP.copy(upper.body.translation() as THREE.Vector3);
    lower.curQ.copy(lower.body.rotation() as THREE.Quaternion);
    upper.curQ.copy(upper.body.rotation() as THREE.Quaternion);
    const contact = v1.copy(lp).lerp(up, rl / (rl + ru));
    const a1 = lower.toLocalDir(v2.copy(contact).sub(lp), new THREE.Vector3());
    const a2 = upper.toLocalDir(v2.copy(contact).sub(up), new THREE.Vector3());
    const rel = lower.curQ.clone().invert().multiply(upper.curQ);
    const jd = RAPIER.JointData.fixed(a1, { x: 0, y: 0, z: 0, w: 1 }, a2, rel.clone().invert());
    const joint = world.createImpulseJoint(jd, lower.body, upper.body, true);
    joint.setContactsEnabled(false);
    const rc = Math.min(rl, ru);
    const s = (26 + rc * rc * 900 * this.stickiness) * upper.toughness;
    const L: Link = { joint, lower, upper, rel: lower.toLocalDir(v2.copy(up).sub(lp), new THREE.Vector3()), strength: s, maxStrength: s };
    lower.up = L;
    upper.down = L;
    if (seam) {
      // угол линии пересечения двух сфер
      const c1 = clamp((dist * dist + rl * rl - ru * ru) / (2 * dist * rl), 0, 0.98);
      const c2 = clamp((dist * dist + ru * ru - rl * rl) / (2 * dist * ru), 0, 0.98);
      lower.seam(lower.toLocalDir(v2.set(0, 1, 0), new THREE.Vector3()), c1, rc * 0.055);
      upper.seam(upper.toLocalDir(v2.set(0, -1, 0), new THREE.Vector3()), c2, rc * 0.075);
    }
    return L;
  }

  unlink(L: Link) {
    if (L.lower.up !== L) return;
    L.lower.up = null;
    L.upper.down = null;
    world.removeImpulseJoint(L.joint, true);
  }

  /** Разрушить ком: осколки, снежная пыль, украшения падают. */
  shatter(b: SnowBody, dir: THREE.Vector3, energy = 1, by = 0) {
    if (b.dead) return;
    const p = b.curP.clone(), R = b.R, m = b.mass;
    const v = v1.copy(b.body.linvel() as THREE.Vector3).clone();
    this.onShatter?.(b, by);
    for (const d of b.decor) this.onDecorDrop?.(d, b, v);
    b.decor.length = 0;
    this.remove(b);
    const n = clamp(Math.round(6 + R * 26), 7, 20);
    let left = m * 0.62;
    for (let i = 0; i < n; i++) {
      const kg = i === n - 1 ? left : Math.min(left, (m * 0.62 * rand(0.5, 1.5)) / n);
      left -= kg;
      const o = new THREE.Vector3().randomDirection().multiplyScalar(R * rand(0.35, 0.8));
      const fv = o.clone().multiplyScalar(rand(1.5, 3.2) * energy / R * 0.5).add(v).addScaledVector(dir, rand(0.4, 2.2) * energy);
      fv.y += rand(0.2, 1.6);
      this.fx.chunk(o.add(p), fv, kg);
    }
    this.fx.burst(p, dir, { grains: 260, powder: 46, speed: 2.6 * Math.sqrt(energy), kg: m * 0.2, spread: R });
    this.field.add(p.x, p.z, m * 0.18, R * 1.5, 0.42);
  }

  /** Луч по настоящей (вылепленной) поверхности комьев. */
  raycast(o: THREE.Vector3, d: THREE.Vector3, max: number, skip?: SnowBody | null): RayHit | null {
    let best: RayHit | null = null;
    const l = new THREE.Vector3(), p = new THREE.Vector3();
    for (const b of this.list) {
      if (b === skip) continue;
      const oc = v1.copy(o).sub(b.curP);
      const B = oc.dot(d), C = oc.lengthSq() - b.maxR * b.maxR, D = B * B - C;
      if (D < 0) continue;
      const s = Math.sqrt(D);
      let t = Math.max(0, -B - s);
      const t1 = -B + s;
      if (t1 < 0 || t > max || (best && t > best.t)) continue;
      const step = Math.max(0.008, b.R * 0.03);
      for (; t <= t1 + step; t += step) {
        p.copy(o).addScaledVector(d, t).sub(b.curP);
        const len = p.length();
        b.toLocalDir(p, l).divideScalar(len || 1);
        if (len <= b.radiusAt(l)) {
          if (t < max && (!best || t < best.t)) best = { body: b, t, point: p.clone().add(b.curP), local: l.clone() };
          break;
        }
      }
    }
    return best;
  }

  /** Попадание снаряда. Возвращает true, если ком разрушен. */
  hit(b: SnowBody, point: THREE.Vector3, vel: THREE.Vector3, mass: number, r: number, dens: number, by: number) {
    const n = v1.copy(point).sub(b.curP).normalize().clone();
    const local = b.toLocalDir(n, new THREE.Vector3());
    const speed = vel.length();
    b.body.applyImpulseAtPoint({ x: vel.x * mass * 1.1, y: vel.y * mass * 1.1, z: vel.z * mass * 1.1 }, point, true);
    const hard = dens / (dens + 420);
    const E = 0.5 * mass * speed * speed * hard;
    if (speed < 7 && dens < 460) {
      // мягкий снежок прилипает комком
      b.deposit(local, mass * 0.8, Math.cos(Math.min(1.2, (r * 1.6) / b.R)), 0);
      b.syncCollider();
      this.fx.burst(point, n, { grains: 14, powder: 3, speed: 1, kg: mass * 0.2, spread: r });
      return false;
    }
    const strength = 38000 * (0.5 + 0.5 * this.stickiness) * b.toughness;
    const depth = clamp((E * 0.6) / (strength * Math.PI * r * r), 0.004, b.R * 0.3);
    const lost = b.dent(local, depth, r * 1.35);
    this.fx.burst(point, n, { grains: 60 + E * 1.2, powder: 9 + E * 0.14, speed: 1.4 + speed * 0.12, kg: lost + mass, spread: r });
    if (E > 30 && Math.random() < 0.7) this.fx.chunk(point.clone().addScaledVector(n, 0.05), n.clone().multiplyScalar(rand(1, 2.6)).add(new THREE.Vector3(rand(-1, 1), rand(0.5, 2), rand(-1, 1))), Math.min(1.2, lost * 0.4 + 0.08));
    for (const c of [...b.decor]) {
      if (c.dir.dot(local) > Math.cos((r * 1.5 + 0.03) / b.R) && Math.random() < 0.35 + E / 120) {
        b.decor.splice(b.decor.indexOf(c), 1);
        this.onDecorDrop?.(c, b, v2.copy(n).multiplyScalar(2).clone());
      }
    }
    b.reseatDecor();
    const J = mass * speed * hard * 2;
    const side = 1 - Math.abs(n.y) * 0.5;
    if (b.down) b.down.strength -= J * side * 2.1;
    if (b.up) b.up.strength -= J * side * 0.9;
    if (b.down && b.down.strength <= 0) {
      this.unlink(b.down);
      b.body.applyImpulse({ x: vel.x * mass * 1.6, y: b.mass * 1.2, z: vel.z * mass * 1.6 }, true);
    }
    const head = b.owner && b.down && !b.up ? 1.9 : 1;
    b.integrity -= (head * E * 0.011) / (b.toughness * (0.5 + 0.5 * Math.sqrt(b.mass / 45)));
    if (b.integrity <= 0) {
      this.shatter(b, v2.copy(vel).normalize().clone(), clamp(0.8 + E / 60, 0.8, 2), by);
      return true;
    }
    return false;
  }

  /** Физика контакта со снегом. Вызывается до шага Rapier. */
  private tick = 0;
  preStep(dt: number) {
    this.tick++;
    for (const b of this.list) {
      const rb = b.body;
      const p = rb.translation();
      if (rb.isSleeping()) {
        b.rollSpeed = 0;
        // подкопали снег под спящим комом — просыпается и оседает
        if (!b.down && (this.tick + b.id) % 12 === 0 && this.field.height(p.x, p.z) < p.y - b.R - 0.02) rb.wakeUp();
        continue;
      }
      const v = rb.linvel(), w = rb.angvel();
      b.lastV.set(v.x, v.y, v.z);
      const calm = Math.abs(v.x) + Math.abs(v.y) + Math.abs(v.z) < 0.5;
      const c = this.field.interactSphere(p.x, p.y, p.z, b.R, calm ? 0.014 : 0.004);
      b.contactArea = c.area;
      b.rollSpeed = 0;
      const M = b.down ? b.mass : b.stackMass();
      // башню держит либо снег, либо сама земля: на смотанном до травы следе она тоже стоит
      const standing = !!b.up && !b.down && !b.owner && !b.held;
      const grounded = c.area > 0 || p.y - b.R < this.field.standHeight(p.x, p.z, 1) + 0.03;
      if (standing && grounded) this.holdStack(b, M * GRAVITY * dt, Math.max(c.radius, b.R * 0.5), dt);
      else b.restQ = null;
      if (c.area <= 0) continue;

      // 1. Опора: снег держит, пока давление ниже его несущей способности
      const need = M * (GRAVITY * dt * (b.held ? 0 : 1) + Math.max(0, -v.y));
      const J = Math.min(c.force * dt, need);
      if (J > 0) rb.applyImpulse({ x: 0, y: J, z: 0 }, false);

      // 2. Трение в пятне контакта: гасит проскальзывание и раскручивает ком
      const cx = -c.nx * b.R * 0.4, cz = -c.nz * b.R * 0.4, cy = -b.R;
      const sx = v.x + w.y * cz - w.z * cy, sz = v.z + w.x * cy - w.y * cx;
      const slip = Math.hypot(sx, sz);
      if (slip > 1e-3 && !standing) {
        const Jt = Math.min(0.75 * J, slip * b.mass * 0.28);
        rb.applyImpulseAtPoint({ x: (-sx / slip) * Jt, y: 0, z: (-sz / slip) * Jt }, { x: p.x + cx, y: p.y + cy, z: p.z + cz }, false);
      }

      // 3. Сопротивление качению: ком всё время выбирается из собственной лунки
      const ws = Math.hypot(w.x, w.y, w.z);
      if (!standing && ws > 1e-3) {
        const I = 0.4 * b.mass * b.R * b.R, slow = !b.pushed && ws * b.R < 0.4;
        const arm = slow ? 0.35 * c.radius : (0.03 * b.R + 0.1 * c.radius) * (b.pushed ? 0.45 : 1);
        const Jr = Math.min(arm * J, I * ws * (slow ? 1 : 0.35));
        rb.applyTorqueImpulse({ x: (-w.x / ws) * Jr, y: (-w.y / ws) * Jr, z: (-w.z / ws) * Jr }, false);
      }
      // откос выталкивает в сторону
      if (!standing && Math.abs(c.nx) + Math.abs(c.nz) > 0.05) rb.applyImpulse({ x: c.nx * J * 0.35, y: 0, z: c.nz * J * 0.35 }, false);

      // 4. Налипание: ком наматывает слой, по которому катится
      const vs = Math.hypot(v.x, v.z);
      const ds = Math.min(vs, ws * b.R * 1.3) * dt;
      b.rollSpeed = ds / dt;
      if (b.canAccrete && !b.held && !b.down && !b.up && ds > 0.0006 && b.R < MAX_R) {
        const a = Math.max(c.radius, 0.05);
        const frac = (1 - Math.exp(-ds / (a * 1.5))) * 0.5 * this.stickiness;
        const kg = this.field.gather(p.x, p.y, p.z, b.R, Math.min(b.R, a * 1.1), frac);
        if (kg > 0) {
          const l = b.toLocalDir(v1.set(cx, cy, cz).normalize(), v2);
          b.deposit(l, kg, Math.cos(clamp((a * 1.25) / b.R, 0.3, 1.0)));
          b.syncCollider();
          b.reseatDecor();
          if (Math.random() < ds * 14) this.fx.burst(v1.set(p.x + rand(-a, a), p.y - b.R * 0.9, p.z + rand(-a, a)), v3.set(0, 1, 0), { grains: 3, powder: 0, speed: 0.8, kg: 0.003, spread: 0.05 });
        }
        this.onRoll?.(vs, b.mass);
      }
    }
  }

  /**
   * Устойчивость башни. Нижний ком сидит в утоптанной лунке: пока центр масс
   * нависает над пятном опоры, реакция снега гасит опрокидывающий момент и
   * возвращает ком на место (статическое трение с якорем). Если момента не
   * хватает, якорь проскальзывает и снеговик падает.
   */
  private holdStack(b: SnowBody, J: number, radius: number, dt: number) {
    const p = b.body.translation(), w = b.body.angvel(), v = b.body.linvel(), r = b.body.rotation();
    const cur = tq.set(r.x, r.y, r.z, r.w);
    if (!b.restQ) {
      b.restQ = cur.clone();
      b.restP.set(p.x, p.y, p.z);
    }
    let I = 0, tx = 0, tz = 0, M = 0;
    for (let q: SnowBody | undefined = b; q; q = q.up?.upper) {
      const o = q.body.translation(), rx = o.x - p.x, ry = o.y - p.y + b.R, rz = o.z - p.z;
      I += q.mass * (rx * rx + ry * ry + rz * rz + 0.4 * q.R * q.R);
      M += q.mass;
      tx -= rz * q.mass * GRAVITY;
      tz += rx * q.mass * GRAVITY;
    }
    // поворот от текущего положения к якорю (малый угол), мировые оси
    const e = q1.copy(cur).invert().premultiply(b.restQ), sg = e.w < 0 ? -2 : 2, k = 0.04 / dt; // момент получает один ком, а инерция у всей башни: усиление держим малым
    // r × (0, −mg, 0) = (rz·mg, 0, −rx·mg): компенсируем вес, вращение и уход от якоря
    let ix = tx * dt + (e.x * sg * k - w.x * 0.24) * I, iz = tz * dt + (e.z * sg * k - w.z * 0.24) * I;
    const cap = J * radius * 0.8, l = Math.hypot(ix, iz);
    if (l > cap) {
      ix *= cap / l;
      iz *= cap / l;
      b.restQ.slerp(cur, 0.5);
    }
    const Iy = 0.4 * b.mass * b.R * b.R;
    b.body.applyTorqueImpulse({ x: ix, y: (e.y * sg * k - w.y * 0.3) * Iy, z: iz }, false);

    let fx = ((b.restP.x - p.x) * k - v.x * 0.35) * M, fz = ((b.restP.z - p.z) * k - v.z * 0.35) * M;
    const lim = J * 0.6, f = Math.hypot(fx, fz);
    if (f > lim) {
      fx *= lim / f;
      fz *= lim / f;
      b.restP.lerp(v3.set(p.x, p.y, p.z), 0.5);
    }
    b.body.applyImpulse({ x: fx, y: 0, z: fz }, false);
  }

  postStep(dt: number) {
    for (const b of [...this.list]) {
      b.age += dt;
      b.prevP.copy(b.curP);
      b.prevQ.copy(b.curQ);
      const p = b.body.translation(), q = b.body.rotation(), v = b.body.linvel();
      b.curP.set(p.x, p.y, p.z);
      b.curQ.set(q.x, q.y, q.z, q.w);
      if (p.y < -20) { this.remove(b); continue; }

      // удар: резкое изменение скорости за шаг
      const dv = Math.hypot(v.x - b.lastV.x, v.y - b.lastV.y, v.z - b.lastV.z) - GRAVITY * dt;
      if (dv > 3.4 && !b.held && b.age > 0.6) {
        b.integrity -= ((dv - 3.4) * 0.16) / b.toughness;
        if (b.down) b.down.strength -= dv * b.mass * 0.12;
        this.fx.burst(v1.set(p.x, p.y - b.R * 0.8, p.z), v2.set(0, 1, 0), { grains: 30, powder: 6, speed: 1.6, kg: b.mass * 0.01, spread: b.R });
        this.fx.sound?.('thud', b.curP, clamp(dv / 8, 0.2, 1) * clamp(b.mass / 60, 0.3, 1.3));
        if (b.integrity <= 0) { this.shatter(b, v2.set(0, 0.4, 0), 1); continue; }
      }

      const L = b.down;
      if (L) {
        // связь держит, пока форма не «поплыла»
        const e = v1.copy(L.rel).applyQuaternion(v2ToQ(L.lower)).add(v3.copy(L.lower.body.translation() as THREE.Vector3)).distanceTo(b.curP);
        if (e > 0.06 + b.R * 0.12 || L.strength <= 0) this.unlink(L);
        else L.strength = Math.min(L.maxStrength, L.strength + dt * L.maxStrength * 0.01);
      }
    }
  }

  render(alpha: number) {
    for (const b of this.list) {
      if (b.geomDirty) b.rebuildGeometry();
      b.mesh.position.lerpVectors(b.prevP, b.curP, alpha);
      b.mesh.quaternion.slerpQuaternions(b.prevQ, b.curQ, alpha);
    }
  }
}

const tq = new THREE.Quaternion();
function v2ToQ(b: SnowBody) {
  const r = b.body.rotation();
  return tq.set(r.x, r.y, r.z, r.w);
}
