import * as THREE from 'three';
import { ALL, G, GRAVITY, RAPIER, STEP, groups, world } from '../core/physics';
import { clamp, noise3, rand, saturate } from '../core/util';
import type { SnowField } from './field';
import { makeSnowMaterial, snowUniforms } from './material';

export type SoundHook = (name: string, at: THREE.Vector3 | null, gain?: number, pitch?: number) => void;

/** Комковатый «камешек» снега для снежков и осколков. */
export function lumpGeometry(detail: number, amp: number, seed: number) {
  const g = new THREE.IcosahedronGeometry(1, detail);
  const p = g.attributes.position;
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).normalize();
    v.multiplyScalar(1 + amp * noise3(v.x * 1.7 + seed, v.y * 1.7, v.z * 1.7) + amp * 0.5 * noise3(v.x * 4.5, v.y * 4.5 + seed, v.z * 4.5));
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.deleteAttribute('uv');
  // сглаженные нормали для неиндексированной сферы
  const map = new Map<string, THREE.Vector3>();
  g.computeVertexNormals();
  const n = g.attributes.normal;
  const key = (i: number) => `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
  for (let i = 0; i < p.count; i++) {
    const k = key(i);
    if (!map.has(k)) map.set(k, new THREE.Vector3());
    map.get(k)!.add(v.fromBufferAttribute(n, i));
  }
  for (let i = 0; i < p.count; i++) {
    v.copy(map.get(key(i))!).normalize();
    n.setXYZ(i, v.x, v.y, v.z);
  }
  return g;
}

interface Chunk {
  body: RAPIER.RigidBody;
  r: number;
  kg: number;
  age: number;
  rest: number;
  lastVy: number;
  scale: THREE.Vector3;
  p0: THREE.Vector3; p1: THREE.Vector3;
  q0: THREE.Quaternion; q1: THREE.Quaternion;
}

interface Splat {
  parent: { curP: THREE.Vector3; curQ: THREE.Quaternion } | null;
  p: THREE.Vector3;
  q: THREE.Quaternion;
  s: THREE.Vector3;
  age: number;
  life: number;
}

const MAX_G = 9000, MAX_C = 180, MAX_S = 260;
const m4 = new THREE.Matrix4(), va = new THREE.Vector3(), vb = new THREE.Vector3(), qa = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);

export interface BurstOpts {
  grains: number;
  powder: number;
  speed: number;
  kg: number;
  spread: number;
}

/** Всё летящее и осыпающееся: зёрна, снежная пыль, осколки, налипшие шлепки. */
export class Fx {
  sound: SoundHook | null = null;
  wind = new THREE.Vector3();
  density = 1; // множитель числа частиц от качества графики

  // зёрна (структура массивов)
  private n = 0;
  private gp = new Float32Array(MAX_G * 3);
  private gv = new Float32Array(MAX_G * 3);
  private ga = new Float32Array(MAX_G * 4); // размер, прозрачность, пыль?, тон
  private life = new Float32Array(MAX_G);
  private life0 = new Float32Array(MAX_G);
  private kg = new Float32Array(MAX_G);
  private points: THREE.Points;
  private pu = { uSun: { value: new THREE.Color() }, uAmb: { value: new THREE.Color() }, uSunW: snowUniforms.uSunW, uPx: { value: 800 } };

  private chunks: Chunk[] = [];
  private chunkMesh: THREE.InstancedMesh;
  private splats: Splat[] = [];
  private splatMesh: THREE.InstancedMesh;

  constructor(scene: THREE.Scene, private field: SnowField) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.gp, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aA', new THREE.BufferAttribute(this.ga, 4).setUsage(THREE.DynamicDrawUsage));
    const m = new THREE.ShaderMaterial({
      uniforms: this.pu,
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        attribute vec4 aA; uniform float uPx; uniform vec3 uSunW; varying vec4 vA; varying vec3 vS;
        void main(){ vec4 mv = viewMatrix * vec4(position, 1.); gl_Position = projectionMatrix * mv;
          gl_PointSize = clamp(uPx * aA.x / max(.15, -mv.z), 1.5, 420.); vA = aA; vS = normalize((viewMatrix * vec4(uSunW, 0.)).xyz);
          vA.y *= smoothstep(.12, .5, -mv.z); }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uSun, uAmb; varying vec4 vA; varying vec3 vS;
        void main(){ vec2 c = gl_PointCoord * 2. - 1.; c.y = -c.y; float r = dot(c, c); if (r > 1.) discard;
          vec3 n = vec3(c, sqrt(1. - r)); float d = dot(n, vS);
          float hard = 1. - vA.z;
          float a = mix(pow(1. - r, 1.6), smoothstep(1., .72, r), hard) * vA.y;
          vec3 col = uAmb * (.75 + .25 * n.y) + uSun * mix(.42 + .25 * d, max(d, 0.) * .9 + .12, hard);
          gl_FragColor = vec4(col * vA.w, a); }`,
    });
    this.points = new THREE.Points(g, m);
    this.points.frustumCulled = false;
    this.points.renderOrder = 6;
    scene.add(this.points);

    const mat = makeSnowMaterial({ mode: 'object', pack: 0.35 });
    this.chunkMesh = new THREE.InstancedMesh(lumpGeometry(3, 0.34, 4.2), mat, MAX_C);
    this.chunkMesh.castShadow = this.chunkMesh.receiveShadow = true;
    this.chunkMesh.frustumCulled = false;
    this.chunkMesh.count = 0;
    scene.add(this.chunkMesh);
    this.splatMesh = new THREE.InstancedMesh(lumpGeometry(3, 0.42, 9.1), mat, MAX_S);
    this.splatMesh.receiveShadow = true;
    this.splatMesh.frustumCulled = false;
    this.splatMesh.count = 0;
    scene.add(this.splatMesh);
  }

  grain(x: number, y: number, z: number, vx: number, vy: number, vz: number, size: number, life: number, powder: number, kg = 0, alpha = 1) {
    let i = this.n;
    if (i >= MAX_G) i = (Math.random() * MAX_G) | 0;
    else this.n++;
    const p = i * 3, a = i * 4;
    this.gp[p] = x; this.gp[p + 1] = y; this.gp[p + 2] = z;
    this.gv[p] = vx; this.gv[p + 1] = vy; this.gv[p + 2] = vz;
    this.ga[a] = size; this.ga[a + 1] = alpha; this.ga[a + 2] = powder; this.ga[a + 3] = rand(0.92, 1.06);
    this.life[i] = this.life0[i] = life;
    this.kg[i] = kg;
  }

  /** Фонтан снега: вылет конусом вдоль нормали + облачко пыли. */
  burst(at: THREE.Vector3, dir: THREE.Vector3, o: BurstOpts) {
    const n = Math.round(o.grains * this.density), kg = n ? o.kg / n : 0;
    for (let i = 0; i < n; i++) {
      va.randomDirection();
      const s = o.speed * rand(0.25, 1.35);
      const px = at.x + va.x * o.spread * Math.random(), py = at.y + va.y * o.spread * Math.random(), pz = at.z + va.z * o.spread * Math.random();
      this.grain(px, py, pz, (va.x * 0.75 + dir.x * 0.8) * s, (va.y * 0.6 + dir.y * 0.9 + 0.45) * s, (va.z * 0.75 + dir.z * 0.8) * s, rand(0.003, 0.0105) * (Math.random() < 0.1 ? 2 : 1), rand(1.2, 3), 0, kg);
    }
    for (let i = 0; i < Math.round(o.powder * this.density); i++) {
      va.randomDirection();
      const s = o.speed * rand(0.1, 0.55);
      this.grain(at.x + va.x * o.spread * 0.7, at.y + va.y * o.spread * 0.7, at.z + va.z * o.spread * 0.7, (va.x + dir.x * 0.6) * s, (va.y * 0.6 + 0.35) * s, (va.z + dir.z * 0.6) * s, rand(0.12, 0.34) * (0.7 + o.spread), rand(0.7, 2.1), 1, 0, rand(0.1, 0.26));
    }
  }

  chunk(p: THREE.Vector3, v: THREE.Vector3, kg: number) {
    if (kg < 0.02) return;
    if (this.chunks.length >= MAX_C) this.dissolve(0);
    const r = clamp(Math.cbrt((3 * kg) / (4 * Math.PI * 400)), 0.025, 0.3);
    const y = Math.max(p.y, this.field.height(p.x, p.z) + r * 0.6);
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(p.x, y, p.z).setLinvel(v.x, v.y, v.z).setAngvel({ x: rand(-9, 9), y: rand(-9, 9), z: rand(-9, 9) }).setLinearDamping(0.12).setAngularDamping(0.8),
    );
    world.createCollider(
      RAPIER.ColliderDesc.ball(r * 0.9).setMass(kg).setFriction(0.9).setRestitution(0.05).setCollisionGroups(groups(G.FRAG, ALL & ~G.FRAG)),
      body,
    );
    body.recomputeMassPropertiesFromColliders();
    const P = new THREE.Vector3(p.x, y, p.z);
    this.chunks.push({
      body, r, kg, age: 0, rest: 0, lastVy: v.y, scale: new THREE.Vector3(rand(0.8, 1.15), rand(0.7, 1), rand(0.8, 1.15)),
      p0: P.clone(), p1: P, q0: new THREE.Quaternion(), q1: new THREE.Quaternion().random(),
    });
  }

  private dissolve(i: number) {
    const c = this.chunks[i];
    this.field.add(c.p1.x, c.p1.z, c.kg, c.r * 1.6, 0.6);
    world.removeRigidBody(c.body);
    this.chunks.splice(i, 1);
  }

  /** Шлепок снега, прилипший к стене, стволу или предмету. */
  splat(p: THREE.Vector3, n: THREE.Vector3, r: number, parent: Splat['parent'] = null) {
    if (this.splats.length >= MAX_S) this.splats.shift();
    qa.setFromUnitVectors(UP, n).multiply(new THREE.Quaternion().setFromAxisAngle(UP, rand(6.28)));
    const s: Splat = { parent, p: p.clone(), q: qa.clone(), s: new THREE.Vector3(r * rand(1.1, 1.6), r * rand(0.22, 0.36), r * rand(1.1, 1.6)), age: 0, life: rand(35, 70) };
    if (parent) {
      const inv = parent.curQ.clone().invert();
      s.p.sub(parent.curP).applyQuaternion(inv);
      s.q.premultiply(inv);
    }
    this.splats.push(s);
  }

  dropSplats(parent: unknown) {
    this.splats = this.splats.filter((s) => s.parent !== parent);
  }

  /** Осколки: опора на снег + крошение при ударе. */
  preStep() {
    for (const c of this.chunks) {
      if (c.body.isSleeping()) continue;
      const p = c.body.translation(), v = c.body.linvel(), w = c.body.angvel();
      c.lastVy = v.y;
      const k = this.field.interactSphere(p.x, p.y, p.z, c.r);
      if (k.area <= 0) continue;
      const J = Math.min(k.force * STEP, c.kg * (GRAVITY * STEP + Math.max(0, -v.y)));
      c.body.applyImpulse({ x: k.nx * J * 0.3 - v.x * c.kg * 0.09, y: J, z: k.nz * J * 0.3 - v.z * c.kg * 0.09 }, true);
      c.body.setAngvel({ x: w.x * 0.88, y: w.y * 0.88, z: w.z * 0.88 }, true);
    }
  }

  postStep(dt: number) {
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const c = this.chunks[i];
      c.p0.copy(c.p1);
      c.q0.copy(c.q1);
      const p = c.body.translation(), q = c.body.rotation(), v = c.body.linvel();
      c.p1.set(p.x, p.y, p.z);
      c.q1.set(q.x, q.y, q.z, q.w);
      c.age += dt;
      const sp = Math.hypot(v.x, v.y, v.z);
      const hit = v.y - c.lastVy;
      if (hit > 2.6 && c.age > 0.06) {
        // раскалывается на части
        this.burst(c.p1, UP, { grains: 10 + c.r * 160, powder: 3, speed: 1.3, kg: c.kg * 0.25, spread: c.r });
        const rest = c.kg * 0.75;
        if (rest > 0.35 && this.chunks.length < MAX_C - 4) {
          const at = c.p1.clone();
          world.removeRigidBody(c.body);
          this.chunks.splice(i, 1);
          for (let k = 0; k < 3; k++) this.chunk(at.clone().add(va.randomDirection().multiplyScalar(c.r * 0.6)), new THREE.Vector3(v.x * 0.5 + rand(-1, 1), rand(0.2, 1), v.z * 0.5 + rand(-1, 1)), rest / 3);
          continue;
        }
        c.kg = rest;
      }
      c.rest = sp < 0.15 ? c.rest + dt : 0;
      if (c.rest > 5 || c.age > 26 || p.y < -20) this.dissolve(i);
    }
  }

  update(dt: number, alpha: number, sun: THREE.Color, amb: THREE.Color, px: number) {
    this.pu.uSun.value.copy(sun);
    this.pu.uAmb.value.copy(amb);
    this.pu.uPx.value = px;
    // зёрна
    const { gp, gv, ga, life, life0, kg } = this;
    const w = this.wind;
    for (let i = 0; i < this.n; i++) {
      const p = i * 3, a = i * 4;
      life[i] -= dt;
      const powder = ga[a + 2] > 0.5;
      const drag = powder ? 3.2 : 0.55;
      const k = Math.exp(-drag * dt);
      gv[p] = w.x * 0.8 + (gv[p] - w.x * 0.8) * k;
      gv[p + 2] = w.z * 0.8 + (gv[p + 2] - w.z * 0.8) * k;
      gv[p + 1] = gv[p + 1] * k - (powder ? 0.9 : GRAVITY) * dt;
      gp[p] += gv[p] * dt;
      gp[p + 1] += gv[p + 1] * dt;
      gp[p + 2] += gv[p + 2] * dt;
      if (powder) {
        ga[a] += dt * 0.22;
        ga[a + 1] *= Math.exp(-dt * 1.5 * (1.4 - saturate(life[i] / life0[i])));
      }
      let dead = life[i] <= 0;
      if (!powder && gp[p + 1] < this.field.height(gp[p], gp[p + 2])) {
        if (kg[i] > 0) this.field.addGrain(gp[p], gp[p + 2], kg[i]);
        dead = true;
      }
      if (dead) {
        const l = --this.n;
        if (l !== i) {
          gp.copyWithin(p, l * 3, l * 3 + 3);
          gv.copyWithin(p, l * 3, l * 3 + 3);
          ga.copyWithin(a, l * 4, l * 4 + 4);
          life[i] = life[l];
          life0[i] = life0[l];
          kg[i] = kg[l];
        }
        i--;
      }
    }
    const g = this.points.geometry;
    g.setDrawRange(0, this.n);
    for (const [name, s] of [['position', 3], ['aA', 4]] as const) {
      const at = g.attributes[name] as THREE.BufferAttribute;
      at.clearUpdateRanges();
      at.addUpdateRange(0, this.n * s);
      at.needsUpdate = true;
    }

    // осколки
    this.chunks.forEach((c, i) => {
      const s = c.r * (c.rest > 4 ? 1 - (c.rest - 4) * 0.35 : 1);
      m4.compose(va.lerpVectors(c.p0, c.p1, alpha), qa.slerpQuaternions(c.q0, c.q1, alpha), vb.copy(c.scale).multiplyScalar(s));
      this.chunkMesh.setMatrixAt(i, m4);
    });
    this.chunkMesh.count = this.chunks.length;
    this.chunkMesh.instanceMatrix.needsUpdate = true;

    // шлепки
    for (let i = this.splats.length - 1; i >= 0; i--) if ((this.splats[i].age += dt) > this.splats[i].life) this.splats.splice(i, 1);
    this.splats.forEach((s, i) => {
      const f = saturate((s.life - s.age) / 6) * saturate(s.age * 22);
      va.copy(s.p);
      qa.copy(s.q);
      if (s.parent) {
        va.applyQuaternion(s.parent.curQ).add(s.parent.curP);
        qa.premultiply(s.parent.curQ);
      }
      m4.compose(va, qa, vb.copy(s.s).multiplyScalar(Math.max(0.001, f)));
      this.splatMesh.setMatrixAt(i, m4);
    });
    this.splatMesh.count = this.splats.length;
    this.splatMesh.instanceMatrix.needsUpdate = true;
  }

  chunkNear(p: THREE.Vector3, r: number) {
    return this.chunks.some((c) => c.p1.distanceToSquared(p) < r * r);
  }
  get grainCount() {
    return this.n;
  }
  get chunkCount() {
    return this.chunks.length;
  }
  clear() {
    for (const c of this.chunks) world.removeRigidBody(c.body);
    this.chunks.length = 0;
    this.splats.length = 0;
    this.n = 0;
  }
}
