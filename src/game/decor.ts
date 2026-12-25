import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RAPIER } from '../core/physics';
import { TAU, mulberry, noise3, rand } from '../core/util';
import type { Decor, SnowBody } from '../snow/bodies';
import { makeSnowMaterial, snowUniforms } from '../snow/material';
import { M } from '../world/materials';

const std = (color: number, roughness = 0.8, extra: THREE.MeshStandardMaterialParameters = {}) => new THREE.MeshStandardMaterial({ color, roughness, ...extra });
const orange = std(0xe8651a, 0.62), felt = std(0x1a1b22, 0.92), ribbon = std(0xb3202a, 0.7), santa = std(0xc01f2b, 0.88), straw = std(0xc79a4b, 0.95);
const enamel = std(0x3f7fb5, 0.35, { metalness: 0.25, side: THREE.DoubleSide });
let snowMat: THREE.Material | null = null;
const snow = () => (snowMat ??= makeSnowMaterial({ mode: 'object', pack: 0.2 }));

/** Вязка: столбики петель и цветные полосы. */
export function knit(a: number, b: number, rows: number) {
  const m = std(a, 0.95);
  m.onBeforeCompile = (s) => {
    s.uniforms.uNoise = snowUniforms.uNoise;
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec2 vK;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvK = uv;');
    const c = new THREE.Color(b);
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec2 vK;').replace('#include <color_fragment>', `#include <color_fragment>
      vec2 k = vK * vec2(${(rows * 2).toFixed(1)}, ${(rows * 5).toFixed(1)});
      float st = fract(k.y * .5 + abs(fract(k.x) - .5));
      float band = step(.5, fract(vK.y * ${(rows / 3).toFixed(2)} + .1));
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(${c.r.toFixed(4)},${c.g.toFixed(4)},${c.b.toFixed(4)}), band);
      diffuseColor.rgb *= .62 + .5 * smoothstep(.05, .5, st) * smoothstep(1., .6, st) + .2 * abs(fract(k.x) - .5);`);
  };
  m.customProgramCacheKey = () => `knit-${b}-${rows}`;
  return m;
}
const scarfMats = [knit(0xb8242f, 0xf0ead8, 9), knit(0x1f6f63, 0xf2c14e, 9), knit(0x27408b, 0xe9eef5, 9)];

export interface DecorDef {
  id: string;
  name: string;
  build: () => THREE.Object3D;
  sink: number;
  mass: number;
  score: number;
  col: (o: THREE.Object3D) => RAPIER.ColliderDesc;
  r: number;
}

function carrot() {
  const g = new THREE.ConeGeometry(0.036, 0.3, 16, 18);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i), f = 1 + 0.09 * Math.sin(y * 95 + 3 * noise3(p.getX(i) * 20, y * 9, 1));
    p.setXYZ(i, p.getX(i) * f + 0.02 * (y + 0.15) ** 2 * 6, y, p.getZ(i) * f);
  }
  g.translate(0, 0.13, 0);
  g.computeVertexNormals();
  return new THREE.Mesh(g, orange);
}
function coalGeo(r: number, seed: number) {
  const g = new THREE.IcosahedronGeometry(r, 1), p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const f = 1 + 0.26 * noise3(p.getX(i) * 40 + seed, p.getY(i) * 40, p.getZ(i) * 40);
    p.setXYZ(i, p.getX(i) * f, p.getY(i) * f * 0.7, p.getZ(i) * f);
  }
  g.computeVertexNormals();
  return g;
}
function arm() {
  const rnd = mulberry((Math.random() * 1e6) | 0), parts: THREE.BufferGeometry[] = [];
  const tube = (a: THREE.Vector3, b: THREE.Vector3, r0: number, r1: number, bend: number) => {
    const mid = a.clone().lerp(b, 0.5).add(new THREE.Vector3((rnd() - 0.5) * bend, 0, (rnd() - 0.5) * bend + bend * 0.4));
    const c = new THREE.QuadraticBezierCurve3(a, mid, b);
    const g = new THREE.TubeGeometry(c, 10, 1, 6), p = g.attributes.position;
    for (let i = 0; i <= 10; i++) {
      const o = c.getPoint(i / 10), r = r0 + (r1 - r0) * (i / 10);
      for (let k = 0; k <= 6; k++) {
        const q = i * 7 + k;
        p.setXYZ(q, o.x + (p.getX(q) - o.x) * r, o.y + (p.getY(q) - o.y) * r, o.z + (p.getZ(q) - o.z) * r);
      }
    }
    parts.push(g);
    return c;
  };
  const main = tube(new THREE.Vector3(0, -0.08, 0), new THREE.Vector3(0.03, 0.62, 0.02), 0.019, 0.009, 0.12);
  for (const [t, ax, l] of [[0.62, 1, 0.17], [0.76, -1, 0.15], [0.97, 0.7, 0.13], [0.97, -0.6, 0.14], [0.97, 0.05, 0.15]]) {
    const s = main.getPoint(t);
    tube(s, s.clone().add(new THREE.Vector3(ax * l * 0.8, l * 0.85, (rnd() - 0.5) * 0.08)), 0.008, 0.0035, 0.03);
  }
  const g = mergeGeometries(parts);
  g.computeVertexNormals();
  return new THREE.Mesh(g, M.darkWood);
}
function topHat() {
  const g = new THREE.Group();
  const pts = [[0, 0.33], [0.150, 0.33], [0.158, 0.322], [0.146, 0.14], [0.150, 0.02], [0.225, 0.008], [0.245, 0.018], [0.245, 0.006], [0.225, -0.008], [0, -0.008]].map(([x, y]) => new THREE.Vector2(x, y));
  g.add(new THREE.Mesh(new THREE.LatheGeometry(pts, 40), new THREE.MeshStandardMaterial({ color: 0x1a1b22, roughness: 0.92, side: THREE.DoubleSide })));
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(0.1515, 0.1525, 0.055, 40, 1, true), ribbon).translateY(0.052));
  const cap = new THREE.Mesh(new THREE.SphereGeometry(0.135, 24, 10, 0, TAU, 0, Math.PI / 2), snow());
  cap.scale.y = 0.2;
  cap.position.y = 0.325;
  g.add(cap);
  return g;
}
function bucket() {
  const g = new THREE.Group();
  const pts = [[0, 0.27], [0.125, 0.27], [0.133, 0.262], [0.178, 0.0], [0.188, -0.004], [0.188, 0.012]].map(([x, y]) => new THREE.Vector2(x, y));
  g.add(new THREE.Mesh(new THREE.LatheGeometry(pts, 40), enamel));
  g.add(new THREE.Mesh(new THREE.TorusGeometry(0.183, 0.006, 8, 40).rotateX(Math.PI / 2), M.tin));
  const h = new THREE.Mesh(new THREE.TorusGeometry(0.185, 0.005, 6, 30, Math.PI), M.tin);
  h.rotation.x = 0.75;
  h.position.y = 0.02;
  g.add(h);
  return g;
}
function santaHat() {
  const g = new THREE.Group();
  const c = new THREE.CatmullRomCurve3([[0, 0, 0], [0, 0.13, 0], [0.03, 0.24, 0], [0.12, 0.30, 0], [0.21, 0.25, 0]].map(([x, y, z]) => new THREE.Vector3(x, y, z)));
  const geo = new THREE.TubeGeometry(c, 28, 1, 22), p = geo.attributes.position;
  for (let i = 0; i <= 28; i++) {
    const o = c.getPoint(i / 28), r = 0.165 * Math.pow(1 - i / 28, 0.8) + 0.012;
    for (let k = 0; k <= 22; k++) {
      const q = i * 23 + k, f = r * (1 + 0.05 * Math.sin(k * 1.4 + i * 0.6));
      p.setXYZ(q, o.x + (p.getX(q) - o.x) * f, o.y + (p.getY(q) - o.y) * f, o.z + (p.getZ(q) - o.z) * f);
    }
  }
  geo.computeVertexNormals();
  const fluff = (r: number, tube: number) => {
    const t = new THREE.TorusGeometry(r, tube, 12, 44).rotateX(Math.PI / 2), q = t.attributes.position;
    for (let i = 0; i < q.count; i++) {
      const f = 1 + 0.12 * noise3(q.getX(i) * 34, q.getY(i) * 34, q.getZ(i) * 34);
      q.setXYZ(i, q.getX(i) * f, q.getY(i) * f, q.getZ(i) * f);
    }
    t.computeVertexNormals();
    return t;
  };
  g.add(new THREE.Mesh(geo, santa), new THREE.Mesh(fluff(0.165, 0.036), M.white));
  const b = new THREE.Mesh(new THREE.IcosahedronGeometry(0.045, 3), M.white);
  b.position.set(0.225, 0.235, 0);
  g.add(b);
  return g;
}
function mouth() {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 6; i++) {
    const a = -0.95 + (i / 5) * 1.9;
    parts.push(coalGeo(0.0135, i * 5).translate(Math.sin(a) * 0.088, 0, -Math.cos(a) * 0.07 + 0.05));
  }
  return new THREE.Mesh(mergeGeometries(parts), M.coal);
}
function broom() {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.016, 1.25, 8), M.post));
  const parts: THREE.BufferGeometry[] = [], rnd = mulberry(6);
  for (let i = 0; i < 46; i++) {
    const a = rnd() * TAU, r = rnd() * 0.07;
    parts.push(new THREE.CylinderGeometry(0.0035, 0.0025, 0.42, 4).rotateZ(Math.cos(a) * r * 3.4).rotateX(Math.sin(a) * r * 3.4).translate(-Math.cos(a) * r * 0.9, 0.80, Math.sin(a) * r * 0.9));
  }
  g.add(new THREE.Mesh(mergeGeometries(parts), straw));
  const t = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.035, 0.06, 12), ribbon);
  t.position.y = 0.64;
  g.add(t);
  g.children.forEach((c) => (c.position.y += 0.05));
  return g;
}

export const DECOR: DecorDef[] = [
  { id: 'carrot', name: 'Морковка', build: carrot, sink: 0.03, mass: 0.08, score: 14, r: 0.04, col: () => RAPIER.ColliderDesc.capsule(0.11, 0.03).setTranslation(0, 0.12, 0) },
  { id: 'eye', name: 'Уголёк', build: () => new THREE.Mesh(coalGeo(0.026, Math.random() * 99), M.coal), sink: 0.004, mass: 0.03, score: 5, r: 0.02, col: () => RAPIER.ColliderDesc.ball(0.02) },
  { id: 'mouth', name: 'Улыбка', build: mouth, sink: 0.002, mass: 0.05, score: 8, r: 0.03, col: () => RAPIER.ColliderDesc.cuboid(0.08, 0.012, 0.03) },
  { id: 'arm', name: 'Рука-ветка', build: arm, sink: 0.02, mass: 0.2, score: 9, r: 0.03, col: () => RAPIER.ColliderDesc.capsule(0.3, 0.025).setTranslation(0, 0.3, 0) },
  { id: 'hat', name: 'Цилиндр', build: topHat, sink: 0.035, mass: 0.3, score: 14, r: 0.12, col: () => RAPIER.ColliderDesc.cylinder(0.16, 0.16).setTranslation(0, 0.15, 0) },
  { id: 'bucket', name: 'Ведро', build: bucket, sink: 0.075, mass: 0.7, score: 12, r: 0.13, col: () => RAPIER.ColliderDesc.cylinder(0.135, 0.16).setTranslation(0, 0.135, 0) },
  { id: 'santa', name: 'Колпак', build: santaHat, sink: 0.05, mass: 0.15, score: 14, r: 0.1, col: () => RAPIER.ColliderDesc.cylinder(0.09, 0.17).setTranslation(0, 0.09, 0) },
  { id: 'scarf', name: 'Шарф', build: () => new THREE.Group(), sink: 0, mass: 0.2, score: 12, r: 0.08, col: () => RAPIER.ColliderDesc.cylinder(0.05, 0.2) },
  { id: 'broom', name: 'Метла', build: broom, sink: 0.02, mass: 0.6, score: 8, r: 0.05, col: () => RAPIER.ColliderDesc.capsule(0.5, 0.04) },
];
export const decorDef = (id: string) => DECOR.find((d) => d.id === id)!;

/** Хвост шарфа: лента на интегрировании Верле, реагирует на ветер и движение. */
export class ScarfTail {
  mesh: THREE.Mesh;
  private p: THREE.Vector3[] = [];
  private o: THREE.Vector3[] = [];
  private static N = 9;
  constructor(private scene: THREE.Scene, public host: SnowBody, private anchor: THREE.Vector3, mat: THREE.Material, private len = 0.42, private width = 0.095) {
    const n = ScarfTail.N, g = new THREE.BufferGeometry(), idx: number[] = [], uv: number[] = [];
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 6), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * 6), 3));
    for (let i = 0; i < n; i++) {
      uv.push(0, 0.1 + (i / n) * 1.2, 0.3, 0.1 + (i / n) * 1.2);
      if (i < n - 1) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
    }
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    const m = (mat as THREE.MeshStandardMaterial).clone();
    m.onBeforeCompile = mat.onBeforeCompile;
    m.customProgramCacheKey = () => mat.customProgramCacheKey() + 'd';
    m.side = THREE.DoubleSide;
    this.mesh = new THREE.Mesh(g, m);
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    scene.add(this.mesh);
    const a = this.world();
    for (let i = 0; i < n; i++) {
      this.p.push(a.clone().add(new THREE.Vector3(0, (-i / (n - 1)) * len, 0)));
      this.o.push(this.p[i].clone());
    }
  }
  private world() {
    return this.anchor.clone().applyQuaternion(this.host.mesh.quaternion).add(this.host.mesh.position);
  }
  step(dt: number, wind: THREE.Vector3, t: number) {
    dt = Math.min(dt, 1 / 40);
    const n = this.p.length, a = this.world(), d = new THREE.Vector3(), seg = this.len / (n - 1);
    const out = d.clone().copy(a).sub(this.host.mesh.position).setY(0).normalize().clone();
    const below = this.host.down?.lower;
    for (let i = 1; i < n; i++) {
      const p = this.p[i], o = this.o[i];
      d.copy(p).sub(o).multiplyScalar(0.955);
      o.copy(p);
      const g = 0.7 + 0.6 * Math.sin(t * 3.1 + i * 0.7 + a.x);
      p.add(d);
      p.y -= 9.8 * dt * dt;
      p.x += wind.x * g * 1.5 * dt * dt;
      p.z += wind.z * g * 1.5 * dt * dt;
    }
    this.p[0].copy(a);
    for (let k = 0; k < 7; k++) {
      for (let i = 1; i < n; i++) {
        const A = this.p[i - 1], B = this.p[i];
        d.copy(B).sub(A);
        const l = d.length() || 1e-4, f = (l - seg) / l;
        if (i === 1) B.addScaledVector(d, -f);
        else { A.addScaledVector(d, f * 0.5); B.addScaledVector(d, -f * 0.5); }
      }
      for (const b of [this.host, below]) {
        if (!b || b.dead) continue;
        for (let i = 1; i < n; i++) {
          d.copy(this.p[i]).sub(b.mesh.position);
          const l = d.length(), r = b.R * 1.03 + 0.012;
          if (l < r) this.p[i].addScaledVector(d, (r - l) / l);
        }
      }
    }
    const pos = this.mesh.geometry.attributes.position as THREE.BufferAttribute, nor = this.mesh.geometry.attributes.normal as THREE.BufferAttribute;
    const side = new THREE.Vector3(0, 1, 0).cross(out).normalize().multiplyScalar(this.width / 2);
    for (let i = 0; i < n; i++) {
      const p = this.p[i];
      pos.setXYZ(i * 2, p.x - side.x, p.y, p.z - side.z);
      pos.setXYZ(i * 2 + 1, p.x + side.x, p.y, p.z + side.z);
    }
    this.mesh.geometry.computeVertexNormals();
    pos.needsUpdate = nor.needsUpdate = true;
  }
  dispose() {
    this.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}

export class DecorSystem {
  tails: ScarfTail[] = [];
  constructor(private scene: THREE.Scene) {}

  /** Прикрепить украшение в направлении dir (локально). up — куда смотрит «верх» предмета. */
  attach(b: SnowBody, id: string, dir: THREE.Vector3, spin = 0, scale = 1): Decor {
    const def = decorDef(id);
    if (id === 'scarf') return this.scarf(b);
    const obj = def.build();
    obj.traverse((o) => { o.castShadow = true; o.receiveShadow = true; });
    const n = dir.clone().normalize();
    const invQ = b.curQ.clone().invert();
    const upW = new THREE.Vector3(0, 1, 0).applyQuaternion(invQ);
    let z = upW.clone().addScaledVector(n, -upW.dot(n));
    if (z.lengthSq() < 0.03) z = new THREE.Vector3(0.3, 0, 1).addScaledVector(n, -new THREE.Vector3(0.3, 0, 1).dot(n));
    z.normalize();
    const x = n.clone().cross(z).normalize();
    obj.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, n, z)).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), spin));
    obj.scale.setScalar(scale);
    const d: Decor = { id, obj, dir: n, sink: def.sink * scale, mass: def.mass };
    b.decor.push(d);
    b.mesh.add(obj);
    b.reseatDecor();
    return d;
  }

  private scarf(b: SnowBody): Decor {
    // шарф ложится в шейный шов, если ком стоит на другом
    const low = b.down?.lower;
    const down = new THREE.Vector3(0, -1, 0).applyQuaternion(b.curQ.clone().invert());
    let ring = b.R * 0.72, drop = b.R * 0.66;
    if (low) {
      const d = b.curP.distanceTo(low.curP);
      const h = (d * d + b.R * b.R - low.R * low.R) / (2 * d);
      ring = Math.sqrt(Math.max(0.01, b.R * b.R - h * h)) * 1.04;
      drop = h - 0.01;
    }
    const mat = scarfMats[(Math.random() * scarfMats.length) | 0];
    const tube = 0.045 + ring * 0.09;
    const g = new THREE.TorusGeometry(ring + tube * 0.35, tube, 12, 56).rotateX(Math.PI / 2), p = g.attributes.position, uv = g.attributes.uv;
    for (let i = 0; i < p.count; i++) {
      const f = 1 + 0.05 * noise3(p.getX(i) * 9, p.getY(i) * 14, p.getZ(i) * 9);
      p.setXYZ(i, p.getX(i) * f, p.getY(i) * 0.9 * f, p.getZ(i) * f);
      uv.setXY(i, uv.getY(i), uv.getX(i) * 4);
    }
    g.computeVertexNormals();
    const obj = new THREE.Group();
    const m = new THREE.Mesh(g, mat);
    m.castShadow = m.receiveShadow = true;
    obj.add(m);
    obj.position.copy(down).multiplyScalar(drop);
    obj.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), down);
    // «перёд» снеговика — там, где морковка
    const nose = b.decor.find((q) => q.id === 'carrot')?.dir ?? new THREE.Vector3(0, 0, 1);
    const f = nose.clone().addScaledVector(down, -nose.dot(down)).normalize();
    const s = f.clone().cross(down).normalize();
    b.mesh.add(obj);
    for (const k of [-0.24, 0.12]) {
      const a = f.clone().multiplyScalar(Math.cos(k + 0.35)).addScaledVector(s, Math.sin(k + 0.35)).multiplyScalar(ring + tube * 1.3).addScaledVector(down, drop + tube * 0.4);
      this.tails.push(new ScarfTail(this.scene, b, a, mat, 0.3 + ring * 0.75 + (k > 0 ? 0.09 : 0), 0.07 + ring * 0.13));
    }
    const d: Decor = { id: 'scarf', obj, dir: down.clone(), sink: 0, mass: 0.2 };
    b.decor.push(d);
    const base = b.R;
    d.sink = base - drop; // reseatDecor держит кольцо на месте
    return d;
  }

  detach(b: SnowBody, d: Decor) {
    b.mesh.remove(d.obj);
    if (d.id === 'scarf') this.dropTails(b);
  }
  dropTails(b: SnowBody) {
    this.tails = this.tails.filter((t) => (t.host === b ? (t.dispose(), false) : true));
  }
  update(dt: number, wind: THREE.Vector3) {
    const t = snowUniforms.uTime.value;
    for (const s of [...this.tails]) {
      if (s.host.dead) this.dropTails(s.host);
      else s.step(dt, wind, t);
    }
  }
}
export { rand };
