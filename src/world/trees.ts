import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ALL, G, RAPIER, groups, setTag, world } from '../core/physics';
import { clamp, fbm2, mulberry, rand, smoothstep } from '../core/util';
import type { Fx } from '../snow/fx';
import type { SnowField } from '../snow/field';
import { snowUniforms } from '../snow/material';
import { SPOTS, groundHeight, iceMask, initialSnow, FRESH } from './terrain';

export interface Tree {
  x: number; z: number; y: number;
  h: number; // высота
  r: number; // радиус кроны у низа
  snow: number; // 0..1 сколько снега на ветвях
  shake: number;
  phase: number;
  idx: number;
}

/**
 * Ель из ярусов отдельных лап. aKind: 0 — ствол, 1 — хвоя, 2 — снежная подушка.
 * aBend — насколько вершина качается.
 */
function spruceGeometry(seed: number, tiers: number, perTier: number, detail: number) {
  const rnd = mulberry(seed);
  const pos: number[] = [], nor: number[] = [], kind: number[] = [], bend: number[] = [], idx: number[] = [];
  const push = (x: number, y: number, z: number, nx: number, ny: number, nz: number, k: number, b: number) => {
    pos.push(x, y, z); nor.push(nx, ny, nz); kind.push(k); bend.push(b);
    return pos.length / 3 - 1;
  };
  // ствол
  const S = 7;
  for (let i = 0; i <= 4; i++) {
    const y = (i / 4) * 0.97, r = 0.03 * (1 - y * 0.92) * (i === 0 ? 1.45 : 1);
    for (let a = 0; a <= S; a++) {
      const t = (a / S) * Math.PI * 2;
      push(Math.cos(t) * r, y, Math.sin(t) * r, Math.cos(t), 0.1, Math.sin(t), 0, y * y * 0.3);
    }
  }
  for (let i = 0; i < 4; i++) for (let a = 0; a < S; a++) {
    const p = i * (S + 1) + a;
    idx.push(p, p + S + 1, p + 1, p + 1, p + S + 1, p + S + 2);
  }
  // лапы
  const seg = detail;
  for (let t = 0; t < tiers; t++) {
    const f = t / (tiers - 1);
    const y0 = 0.13 + 0.82 * Math.pow(f, 0.92);
    const len0 = 0.235 * Math.pow(1 - f, 0.82) + 0.018;
    const n = Math.max(4, Math.round(perTier * (1 - f * 0.55)));
    for (let b = 0; b < n; b++) {
      const an = ((b + rnd() * 0.55) / n) * Math.PI * 2 + t * 2.4;
      const len = len0 * (0.8 + rnd() * 0.38), y = y0 + (rnd() - 0.5) * 0.02;
      const droop = 0.2 + 0.5 * (1 - f) + rnd() * 0.15, wid = len * (0.33 + rnd() * 0.12) + 0.005;
      const ca = Math.cos(an), sa = Math.sin(an);
      const spine = (s: number): [number, number] => [s * len, y - droop * len * s * s * 0.95 + s * len * 0.13];
      for (let layer = 1; layer <= 2; layer++) {
        const start = pos.length / 3;
        for (let i = 0; i <= seg; i++) {
          const s = i / seg;
          const [d, yy] = spine(s);
          // пильчатый край хвои, у снега край ровнее
          const jag = layer === 1 ? 1 + (i % 2 ? 0.34 : -0.2) : 0.8;
          const w = wid * Math.sin(Math.min(1, s * 1.5 + 0.12) * Math.PI * 0.5) * (1 - s * s * 0.86) * jag;
          const cols = [-1, -0.5, 0, 0.5, 1];
          for (const c of cols) {
            const side = c * w, sag = -(Math.abs(c) ** 1.6) * w * 0.55;
            const puff = layer === 2 ? (1 - c * c) * (0.011 + 0.028 * len / 0.2) * Math.sin(Math.min(1, s * 1.15 + 0.12) * Math.PI) : 0;
            const nx = c * 0.55, ny = 0.85;
            push(ca * d - sa * side, yy + sag, sa * d + ca * side, -sa * nx + ca * 0.25, ny, ca * nx + sa * 0.25, layer === 2 ? 2 + Math.min(0.99, puff * 14) : 1, 0.25 * y + s * 0.75);
          }
        }
        for (let i = 0; i < seg; i++) for (let c = 0; c < 4; c++) {
          const p = start + i * 5 + c;
          idx.push(p, p + 1, p + 5, p + 1, p + 6, p + 5);
        }
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('aKind', new THREE.Float32BufferAttribute(kind, 1));
  g.setAttribute('aBend', new THREE.Float32BufferAttribute(bend, 1));
  g.setIndex(idx);
  return g;
}

function treeMaterial(wind: { value: THREE.Vector3 }) {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.92, side: THREE.DoubleSide });
  const patch = (sh: { uniforms: Record<string, THREE.IUniform>; vertexShader: string; fragmentShader: string }) => {
    sh.uniforms.uTime = snowUniforms.uTime;
    sh.uniforms.uNoise = snowUniforms.uNoise;
    sh.uniforms.uWind = wind;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        attribute float aKind, aBend; attribute vec4 aTree; // снег, тряска, фаза, тон
        uniform float uTime; uniform vec3 uWind; varying float vKind; varying float vTone; varying vec3 vTP;`)
      .replace('#include <begin_vertex>', `vec3 transformed = position;
        vKind = aKind; vTone = aTree.w;
        if (aKind >= 2.) transformed.y += fract(aKind) / 14. * aTree.x + mix(-.005, .0016, smoothstep(.0, .12, aTree.x));
        {
          float ws = length(uWind.xz);
          float sw = sin(uTime * (1.1 + aTree.z * .3) + aTree.z * 6.3 + position.y * 2.) * (.004 + ws * .0022)
                   + sin(uTime * 17. + aTree.z * 9. + position.y * 5.) * aTree.y * .022;
          float fl = sin(uTime * 2.3 + position.x * 21. + position.z * 17. + aTree.z * 5.) * (.0015 + ws * .0009);
          transformed.x += (sw + uWind.x * .0035) * aBend;
          transformed.z += (sw * .6 + uWind.z * .0035) * aBend;
          transformed.y += (fl + sin(uTime * 23. + position.x * 30.) * aTree.y * .014) * aBend;
        }
        vTP = (instanceMatrix * vec4(position, 1.)).xyz;`);
  };
  m.onBeforeCompile = (sh) => {
    patch(sh);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying float vKind; varying float vTone; varying vec3 vTP; uniform sampler2D uNoise;`)
      .replace('#include <color_fragment>', `
        vec3 nz = texture2D(uNoise, vTP.xz * .9 + vTP.y * .7).xyz;
        vec3 bark = mix(vec3(.10,.065,.045), vec3(.20,.14,.10), nz.z);
        vec3 needle = mix(vec3(.018,.060,.045), vec3(.050,.125,.070), nz.z + vTone * .35 - .15);
        vec3 snw = vec3(.90,.93,.97);
        diffuseColor.rgb = vKind < .5 ? bark : vKind < 1.5 ? needle : snw;`)
      .replace('#include <normal_fragment_begin>', `
        vec3 normal = normalize(vNormal);
        if (vKind > .5 && !gl_FrontFacing) normal = normalize(normal * vec3(1., .2, 1.) - vec3(0., .3, 0.));
        normal = normalize(normal + (texture2D(uNoise, vTP.xy * 2.3 + vTP.z).xyz - .5) * (vKind < 1.5 ? .9 : .35));
        vec3 nonPerturbedNormal = normal;`);
  };
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
  depth.onBeforeCompile = patch;
  return { m, depth };
}

export class Trees {
  list: Tree[] = [];
  private mesh: THREE.InstancedMesh;
  private attr: THREE.InstancedBufferAttribute;
  private wind = { value: new THREE.Vector3() };
  private loadSnow = 0;

  constructor(scene: THREE.Scene, private field: SnowField, private fx: Fx) {
    const rnd = mulberry(5);
    const spots: [number, number, number][] = [];
    // главная ёлка стоит отдельно
    spots.push([SPOTS.tree.x, SPOTS.tree.z, 7.6]);
    const free = (x: number, z: number, m: number) =>
      iceMask(x, z) < 0.01 &&
      Math.hypot(x - SPOTS.pond.x, z - SPOTS.pond.z) > 11 &&
      Math.hypot(x - SPOTS.cabin.x, z - SPOTS.cabin.z) > 6.5 &&
      Math.hypot(x - SPOTS.range.x, z - SPOTS.range.z) > 6 &&
      Math.hypot(x - SPOTS.fire.x, z - SPOTS.fire.z) > 5 &&
      Math.hypot(x - SPOTS.hill.x * 0.55, z - SPOTS.hill.z * 0.55) > 8.5 &&
      spots.every((s) => Math.hypot(x - s[0], z - s[1]) > m);
    for (let i = 0; i < 1400 && spots.length < 30; i++) {
      const a = rnd() * 6.283, r = 13 + rnd() * 17;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      if (Math.abs(x) < 29 && Math.abs(z) < 29 && free(x, z, 3.2)) spots.push([x, z, 3.4 + rnd() * 4.2]);
    }

    const geo = spruceGeometry(31, 17, 12, 6);
    const { m, depth } = treeMaterial(this.wind);
    this.attr = new THREE.InstancedBufferAttribute(new Float32Array(spots.length * 4), 4);
    this.attr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aTree', this.attr);
    this.mesh = new THREE.InstancedMesh(geo, m, spots.length);
    this.mesh.customDepthMaterial = depth;
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    const M = new THREE.Matrix4(), Q = new THREE.Quaternion();
    spots.forEach(([x, z, h], i) => {
      const y = field.ground(x, z) - 0.05;
      const w = h * (0.95 + rnd() * 0.25);
      Q.setFromEuler(new THREE.Euler((rnd() - 0.5) * 0.05, rnd() * 6.28, (rnd() - 0.5) * 0.05));
      M.compose(new THREE.Vector3(x, y, z), Q, new THREE.Vector3(w, h, w));
      this.mesh.setMatrixAt(i, M);
      const t: Tree = { x, z, y, h, r: w * 0.25, snow: 1, shake: 0, phase: rnd() * 6, idx: i };
      this.list.push(t);
      this.attr.setXYZW(i, 1, 0, t.phase, rnd());
      // приствольная лунка: под кроной снега меньше
      field.carveStatic((px, pz) => 0.25 + 0.75 * smoothstep(0.12, t.r * 0.95, Math.hypot(px - x, pz - z)), x - t.r, z - t.r, x + t.r, z + t.r);
      const c = world.createCollider(
        RAPIER.ColliderDesc.cylinder(h * 0.32, Math.max(0.09, w * 0.03)).setTranslation(x, y + h * 0.32, z).setFriction(0.7).setCollisionGroups(groups(G.STATIC, ALL)),
      );
      setTag(c, { kind: 'tree', ref: t, onHit: (p, v, mass) => this.hit(t, new THREE.Vector3(p.x, p.y, p.z), Math.hypot(v.x, v.y, v.z) * mass * 1.6) });
    });
    scene.add(this.mesh);
    this.forest(scene, m, depth);
  }

  /** Лес за двором: упрощённые ели. */
  private forest(scene: THREE.Scene, mat: THREE.Material, _d: THREE.Material) {
    const rnd = mulberry(99);
    const make = (n: number, r0: number, r1: number, geo: THREE.BufferGeometry, shadow: boolean) => {
      const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), out: THREE.Matrix4[] = [], a: number[] = [];
      for (let i = 0; i < n * 5 && out.length < n; i++) {
        const an = rnd() * 6.283, r = Math.sqrt(rnd() * (r1 * r1 - r0 * r0) + r0 * r0);
        const x = Math.cos(an) * r, z = Math.sin(an) * r;
        if (Math.max(Math.abs(x), Math.abs(z)) < 31.5) continue;
        if (fbm2(x * 0.02 + 40, z * 0.02, 3) + smoothstep(90, 30, r) * 0.28 < -0.04) continue;
        const y = groundHeight(x, z) + initialSnow(x, z) / FRESH - 0.5;
        if (y > 62) continue;
        const h = 4.5 + rnd() * 6.5, w = h * (0.85 + rnd() * 0.35);
        Q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rnd() * 6.28);
        out.push(M.compose(new THREE.Vector3(x, y, z), Q, new THREE.Vector3(w, h, w)).clone());
        a.push(0.75 + rnd() * 0.25, 0, rnd() * 6, rnd());
      }
      geo.setAttribute('aTree', new THREE.InstancedBufferAttribute(new Float32Array(a), 4));
      const mesh = new THREE.InstancedMesh(geo, mat, out.length);
      out.forEach((q, i) => mesh.setMatrixAt(i, q));
      mesh.computeBoundingSphere();
      mesh.frustumCulled = false;
      mesh.castShadow = shadow;
      if (shadow) mesh.customDepthMaterial = _d;
      scene.add(mesh);
    };
    make(230, 32, 78, spruceGeometry(7, 11, 8, 3), true);
    make(1500, 75, 250, spruceGeometry(8, 6, 5, 2), false);
  }

  /** Дерево вздрогнуло: снег с ветвей лавиной идёт вниз. */
  hit(t: Tree, at: THREE.Vector3, impulse: number) {
    t.shake = Math.min(1.6, t.shake + 0.25 + impulse * 0.05);
    const drop = Math.min(t.snow, 0.10 + impulse * 0.022);
    if (drop < 0.02) return;
    t.snow -= drop;
    const n = Math.round(4 + drop * 34);
    for (let i = 0; i < n; i++) {
      const f = Math.pow(Math.random(), 0.7), y = t.y + t.h * (0.2 + 0.7 * (1 - f));
      const rr = t.r * f * rand(0.35, 1), near = Math.atan2(at.z - t.z, at.x - t.x);
      const a = Math.random() < 0.6 ? near + rand(-1, 1) : rand(6.28);
      const p = new THREE.Vector3(t.x + Math.cos(a) * rr, y, t.z + Math.sin(a) * rr);
      const v = new THREE.Vector3(Math.cos(a) * rand(0.2, 0.9), rand(-0.5, 0.2), Math.sin(a) * rand(0.2, 0.9));
      if (i % 2 === 0) this.fx.chunk(p, v, rand(0.1, 0.7) * (0.5 + t.h / 8));
      this.fx.burst(p, v.setLength(0.3), { grains: 34, powder: 5, speed: 0.7, kg: 0.35, spread: t.r * 0.22 });
    }
    this.fx.sound?.('slide', at, clamp(0.3 + drop * 1.4, 0, 1));
  }

  /** Снежок влетел в крону? */
  canopy = (p: THREE.Vector3, v: THREE.Vector3, mass: number) => {
    for (const t of this.list) {
      const dy = p.y - t.y - t.h * 0.12;
      if (dy < 0 || dy > t.h * 0.86) continue;
      const R = t.r * (1 - dy / (t.h * 0.88)) * 0.92;
      const d = Math.hypot(p.x - t.x, p.z - t.z);
      if (d > R) continue;
      if (Math.random() < 0.10 + 0.16 * (1 - d / Math.max(R, 0.01))) {
        this.hit(t, p, v.length() * mass);
        return true;
      }
      t.shake = Math.min(1.2, t.shake + 0.04);
    }
    return false;
  };

  update(dt: number, wind: THREE.Vector3, snowfall: number) {
    this.wind.value.lerp(wind, Math.min(1, dt * 1.5));
    this.loadSnow = snowfall;
    for (const t of this.list) {
      t.shake *= Math.exp(-dt * 2.6);
      t.snow = Math.min(1, t.snow + dt * this.loadSnow * 0.012);
      // в сильный ветер ветви сами сбрасывают снег
      if (wind.length() > 5 && Math.random() < dt * 0.012) this.hit(t, new THREE.Vector3(t.x + rand(-1, 1), t.y + t.h * 0.5, t.z + rand(-1, 1)), 2);
      this.attr.setX(t.idx, t.snow);
      this.attr.setY(t.idx, t.shake);
    }
    this.attr.needsUpdate = true;
  }
  reset() {
    for (const t of this.list) { t.snow = 1; t.shake = 0; }
  }
}
export { mergeGeometries };
