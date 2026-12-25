import * as THREE from 'three';
import { groundHeight, initialSnow, FRESH } from '../world/terrain';
import { CELL, HALF, N, SnowField } from './field';
import { makeSnowMaterial, snowUniforms } from './material';

const CH = 64; // клеток в чанке (4 м)
const CN = N / CH;
const STEPS = [1, 2, 4, 8];

/** Сетка чанка с «юбкой», закрывающей щели между уровнями детализации. */
function chunkGeometry(step: number) {
  const n = CH / step, w = n + 1;
  const pos: number[] = [], idx: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) pos.push(i * step, 0, j * step);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const a = j * w + i;
      idx.push(a, a + w, a + 1, a + 1, a + w, a + w + 1);
    }
  const edge = (get: (q: number) => number, flip: boolean) => {
    const s = pos.length / 3;
    for (let q = 0; q <= n; q++) {
      const a = get(q);
      pos.push(pos[a * 3], 0.35, pos[a * 3 + 2]);
    }
    for (let q = 0; q < n; q++) {
      const a = get(q), b = get(q + 1), c = s + q, d = s + q + 1;
      if (flip) idx.push(a, b, c, b, d, c);
      else idx.push(a, c, b, b, c, d);
    }
  };
  edge((q) => q, false);
  edge((q) => n * w + q, true);
  edge((q) => q * w, true);
  edge((q) => q * w + n, false);
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(pos.length).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  g.setIndex(idx);
  const off = new THREE.InstancedBufferAttribute(new Float32Array(CN * CN * 2), 2);
  off.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('iOff', off);
  g.instanceCount = 0;
  return g;
}

export class FieldMesh {
  group = new THREE.Group();
  material: THREE.MeshStandardMaterial;
  private geos = STEPS.map(chunkGeometry);
  private frustum = new THREE.Frustum();
  private m = new THREE.Matrix4();
  private box = new THREE.Box3();
  lodScale = 1;

  constructor(private field: SnowField) {
    snowUniforms.uField.value = field.tex;
    this.material = makeSnowMaterial({ mode: 'field' });
    for (const g of this.geos) {
      const mesh = new THREE.Mesh(g, this.material);
      mesh.frustumCulled = false;
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      this.group.add(mesh);
    }
    this.group.add(this.farTerrain());
  }

  update(cam: THREE.PerspectiveCamera) {
    this.frustum.setFromProjectionMatrix(this.m.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    const counts = [0, 0, 0, 0];
    const cp = cam.position, s = this.lodScale;
    for (let j = 0; j < CN; j++)
      for (let i = 0; i < CN; i++) {
        const x = -HALF + (i + 0.5) * CH * CELL, z = -HALF + (j + 0.5) * CH * CELL;
        const h = this.field.height(x, z);
        this.box.min.set(x - 2, h - 2.5, z - 2);
        this.box.max.set(x + 2, h + 2.5, z + 2);
        if (!this.frustum.intersectsBox(this.box)) continue;
        const d = Math.hypot(x - cp.x, z - cp.z, Math.max(0, cp.y - h - 2));
        const l = d < 11 * s ? 0 : d < 21 * s ? 1 : d < 38 * s ? 2 : 3;
        const a = this.geos[l].getAttribute('iOff') as THREE.InstancedBufferAttribute;
        a.setXY(counts[l]++, i * CH, j * CH);
      }
    this.geos.forEach((g, l) => {
      g.instanceCount = counts[l];
      const a = g.getAttribute('iOff') as THREE.InstancedBufferAttribute;
      a.clearUpdateRanges();
      a.addUpdateRange(0, counts[l] * 2);
      a.needsUpdate = true;
      this.group.children[l].visible = counts[l] > 0;
    });
  }

  /** Холмы и горы вокруг двора — статичная сетка с растущим шагом. */
  private farTerrain() {
    const A = 288, R: number[] = [];
    const pos: number[] = [], idx: number[] = [];
    const inner = HALF - CELL * 1.5;
    // первый контур — квадрат по краю поля, дальше плавно переходит в круг
    for (let r = 0; r < 74; r++) R.push(Math.pow(r / 73, 2.4));
    for (let r = 0; r < R.length; r++) {
      const t = R[r], k = Math.min(1, t * 26);
      for (let a = 0; a < A; a++) {
        const an = (a / A) * Math.PI * 2 + Math.PI / 4;
        const c = Math.cos(an), s = Math.sin(an);
        const sq = inner / Math.max(Math.abs(c), Math.abs(s));
        const rr = sq * (1 - k) + inner * 1.42 * k + t * 640;
        const x = c * rr, z = s * rr;
        let y = groundHeight(x, z) + initialSnow(x, z) / FRESH;
        if (r === 0) y -= 0.05;
        pos.push(x, y, z);
      }
    }
    for (let r = 0; r < R.length - 1; r++)
      for (let a = 0; a < A; a++) {
        const p = r * A + a, q = r * A + ((a + 1) % A);
        idx.push(p, q, p + A, q, q + A, p + A);
      }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, makeSnowMaterial({ mode: 'world', pack: 0.05, rock: true }));
    m.receiveShadow = true;
    m.frustumCulled = false;
    return m;
  }
}
