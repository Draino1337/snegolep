import * as THREE from 'three';
import { clamp, lerp, noise2, rand, saturate } from '../core/util';
import { ALL, G, RAPIER, groups, world } from '../core/physics';
import { FRESH, groundHeight, iceMask, initialSnow } from '../world/terrain';

export const N = 1024; // клеток по стороне
export const CELL = 1 / 16; // 6,25 см
export const HALF = (N * CELL) / 2; // 32 м
export const RHO = 500; // кг/м³ при относительной плотности 1
const AREA = CELL * CELL;
const TILE = 32;
const TN = N / TILE;
const COL_STEP = 4; // шаг коллайдера: 25 см
const COL_N = N / COL_STEP;

/** Несущая способность снега, Па. Растёт с плотностью экспоненциально. */
export function bearing(d: number) {
  return 850 * Math.exp(9 * (d - 0.35));
}

export interface Contact {
  force: number; // предельная сила опоры, Н
  area: number; // площадь пятна, м²
  sink: number; // глубина осадки в центре, м
  radius: number; // эквивалентный радиус пятна
  avail: number; // масса снега под пятном, кг
  nx: number;
  nz: number;
}

/**
 * Поле снега. В каждой клетке хранятся масса (толщина, если спрессовать до предела)
 * и фактическая толщина слоя. Их отношение — плотность. Любое действие в игре —
 * шаг, качение кома, лопата, удар снежка, осыпание — перераспределяет эти две
 * величины, поэтому снег не берётся из ниоткуда.
 */
export class SnowField {
  base = new Float32Array(N * N);
  mass = new Float32Array(N * N);
  thick = new Float32Array(N * N);
  mass0 = new Float32Array(N * N);
  ice = new Float32Array(N * N);

  /** R — высота, G — уплотнённость, B — толщина, A — лёд */
  texData = new Float32Array(N * N * 4);
  tex: THREE.DataTexture;

  private dirty = new Uint8Array(TN * TN);
  private active = new Uint8Array(TN * TN);
  private activeList: number[] = [];
  private colHeights = new Float32Array(COL_N * COL_N);
  private collider!: RAPIER.Collider;
  private colDirty = false;
  private colTimer = 0;
  private fallRow = 0;
  /** Последний полностью загруженный слой ещё не отправлялся на GPU. */
  private fullUpload = true;

  readonly contact: Contact = { force: 0, area: 0, sink: 0, radius: 0, avail: 0, nx: 0, nz: 0 };

  constructor() {
    this.tex = new THREE.DataTexture(this.texData, N, N, THREE.RGBAFormat, THREE.FloatType);
    this.tex.magFilter = this.tex.minFilter = THREE.LinearFilter;
    this.tex.wrapS = this.tex.wrapT = THREE.ClampToEdgeWrapping;
    this.tex.generateMipmaps = false;
    this.tex.flipY = false;
    this.reset();
  }

  /** Первозданный снег. */
  reset() {
    for (let j = 0; j < N; j++) {
      const z = -HALF + j * CELL;
      for (let i = 0; i < N; i++) {
        const x = -HALF + i * CELL;
        const k = j * N + i;
        this.base[k] = groundHeight(x, z);
        this.ice[k] = iceMask(x, z);
        const m = initialSnow(x, z);
        this.mass0[k] = m;
        this.mass[k] = m;
        this.thick[k] = m / (FRESH + 0.03 * noise2(x * 0.6, z * 0.6));
      }
    }
    this.syncAll();
  }

  /** Убрать снег там, где он не должен лежать (под домом, вокруг стволов). */
  carveStatic(fn: (x: number, z: number) => number, x0: number, z0: number, x1: number, z1: number) {
    const [i0, i1, j0, j1] = this.range((x0 + x1) / 2, (z0 + z1) / 2, Math.max(x1 - x0, z1 - z0) / 2);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const f = fn(-HALF + i * CELL, -HALF + j * CELL);
        if (f >= 1) continue;
        const k = j * N + i;
        this.mass[k] *= f;
        this.thick[k] *= f;
        this.mass0[k] *= f;
      }
  }

  syncAll() {
    this.dirty.fill(1);
    this.commitTiles();
    this.fullUpload = true;
    this.tex.needsUpdate = true;
    this.rebuildCollider(true);
  }

  // ─────────────────────────── выборка ───────────────────────────

  private range(x: number, z: number, r: number): [number, number, number, number] {
    return [
      Math.max(0, Math.ceil((x - r + HALF) / CELL)),
      Math.min(N - 1, Math.floor((x + r + HALF) / CELL)),
      Math.max(0, Math.ceil((z - r + HALF) / CELL)),
      Math.min(N - 1, Math.floor((z + r + HALF) / CELL)),
    ];
  }

  private bilinear(fn: (k: number) => number, x: number, z: number) {
    const fx = clamp((x + HALF) / CELL, 0, N - 1.001), fz = clamp((z + HALF) / CELL, 0, N - 1.001);
    const i = fx | 0, j = fz | 0, u = fx - i, v = fz - j, k = j * N + i;
    return lerp(lerp(fn(k), fn(k + 1), u), lerp(fn(k + N), fn(k + N + 1), u), v);
  }

  inside(x: number, z: number) {
    return Math.abs(x) < HALF - 0.1 && Math.abs(z) < HALF - 0.1;
  }

  /** Верх снежного покрова. */
  height(x: number, z: number) {
    if (!this.inside(x, z)) return groundHeight(x, z) + initialSnow(x, z) / FRESH;
    const fx = (x + HALF) / CELL, fz = (z + HALF) / CELL;
    const i = Math.min(fx | 0, N - 2), j = Math.min(fz | 0, N - 2), u = fx - i, v = fz - j, k = j * N + i;
    const b = this.base, t = this.thick;
    const h00 = b[k] + t[k], h10 = b[k + 1] + t[k + 1], h01 = b[k + N] + t[k + N], h11 = b[k + N + 1] + t[k + N + 1];
    return (h00 * (1 - u) + h10 * u) * (1 - v) + (h01 * (1 - u) + h11 * u) * v;
  }
  ground(x: number, z: number) {
    if (!this.inside(x, z)) return groundHeight(x, z);
    return this.bilinear((k) => this.base[k], x, z);
  }
  depth(x: number, z: number) {
    return this.height(x, z) - this.ground(x, z);
  }
  density(x: number, z: number) {
    if (!this.inside(x, z)) return FRESH;
    const m = this.bilinear((k) => this.mass[k], x, z), t = this.bilinear((k) => this.thick[k], x, z);
    return t > 1e-4 ? clamp(m / t, 0.2, 1) : 1;
  }
  isIce(x: number, z: number) {
    if (!this.inside(x, z)) return false;
    return this.bilinear((k) => this.ice[k], x, z) > 0.6 && this.depth(x, z) < 0.07;
  }
  /** Высота, на которой встанет нога: снег уплотняется, пока не выдержит вес. */
  standHeight(x: number, z: number, need = 0.7) {
    if (!this.inside(x, z)) return groundHeight(x, z) + initialSnow(x, z) / need;
    return this.bilinear((k) => this.base[k] + Math.min(this.thick[k], this.mass[k] / need), x, z);
  }
  normal(x: number, z: number, out: THREE.Vector3, e = 0.12) {
    return out
      .set(this.height(x - e, z) - this.height(x + e, z), 2 * e, this.height(x, z - e) - this.height(x, z + e))
      .normalize();
  }
  raycast(o: THREE.Vector3, d: THREE.Vector3, max: number) {
    let t = 0.05, pt = 0;
    for (let n = 0; n < 200 && t < max; n++) {
      const g = o.y + d.y * t - this.height(o.x + d.x * t, o.z + d.z * t);
      if (g < 0) {
        let a = pt, b = t;
        for (let q = 0; q < 8; q++) {
          const m = (a + b) / 2;
          if (o.y + d.y * m < this.height(o.x + d.x * m, o.z + d.z * m)) b = m;
          else a = m;
        }
        return b;
      }
      pt = t;
      t += Math.max(0.03, Math.min(0.6, g * 0.5));
    }
    return -1;
  }

  // ─────────────────────────── изменения ───────────────────────────

  private touch(i0: number, i1: number, j0: number, j1: number, activate = true, hard = true) {
    // +1 клетка: соседние тайлы используют эти высоты для нормалей
    const a0 = Math.max(0, i0 - 1) >> 5, a1 = Math.min(N - 1, i1 + 1) >> 5;
    const b0 = Math.max(0, j0 - 1) >> 5, b1 = Math.min(N - 1, j1 + 1) >> 5;
    for (let b = b0; b <= b1; b++)
      for (let a = a0; a <= a1; a++) {
        const t = b * TN + a;
        this.dirty[t] = 1;
        if (activate) this.activate(t);
      }
    if (hard) this.colDirty = true;
  }
  private activate(t: number) {
    if (!this.active[t]) this.activeList.push(t);
    this.active[t] = 14; // сколько спокойных проходов до засыпания
  }

  /**
   * Шар вдавливается в снег. Снег под ним уплотняется, а мы получаем предельную
   * силу опоры и пятно контакта. Одновременно это и след на поверхности.
   */
  interactSphere(px: number, py: number, pz: number, r: number, skin = 0.004): Contact {
    const c = this.contact;
    c.force = c.area = c.sink = c.radius = c.avail = c.nx = c.nz = 0;
    if (!this.inside(px, pz)) return c;
    const [i0, i1, j0, j1] = this.range(px, pz, r);
    const { base, mass, thick } = this;
    const r2 = r * r;
    let changed = false, x0 = N, x1 = 0, z0 = N, z1 = 0;
    for (let j = j0; j <= j1; j++) {
      const dz = -HALF + j * CELL - pz;
      for (let i = i0; i <= i1; i++) {
        const dx = -HALF + i * CELL - px;
        const d2 = dx * dx + dz * dz;
        if (d2 >= r2) continue;
        const yb = py - Math.sqrt(r2 - d2);
        const k = j * N + i;
        const gap = base[k] + thick[k] - yb;
        if (gap < -skin) continue;
        const m = mass[k];
        if (m < 1e-4) continue;
        let t = thick[k];
        const nt = Math.max(yb - base[k], m);
        if (nt < t - 1e-5) {
          c.sink = Math.max(c.sink, t - nt);
          thick[k] = t = nt;
          changed = true;
          if (i < x0) x0 = i;
          if (i > x1) x1 = i;
          if (j < z0) z0 = j;
          if (j > z1) z1 = j;
        }
        const f = bearing(Math.min(1, m / t)) * AREA;
        c.force += f;
        c.area += AREA;
        c.avail += m * AREA * RHO;
        c.nx -= dx * f;
        c.nz -= dz * f;
      }
    }
    if (c.force > 0) {
      c.nx /= c.force * r;
      c.nz /= c.force * r;
      c.radius = Math.sqrt(c.area / Math.PI);
    }
    if (changed) this.touch(x0, x1, z0, z1, true, false);
    return c;
  }

  /** Снять долю снега под пятном контакта (ком наматывает слой). Возвращает кг. */
  gather(px: number, py: number, pz: number, R: number, r: number, frac: number) {
    const [i0, i1, j0, j1] = this.range(px, pz, r);
    const { base, mass, thick } = this;
    let kg = 0;
    for (let j = j0; j <= j1; j++) {
      const dz = -HALF + j * CELL - pz;
      for (let i = i0; i <= i1; i++) {
        const dx = -HALF + i * CELL - px;
        const d2 = dx * dx + dz * dz;
        if (d2 >= r * r) continue;
        const k = j * N + i;
        if (base[k] + thick[k] < py - Math.sqrt(R * R - d2) - 0.012) continue;
        // рваный край: местами снег отрывается до земли, местами нет
        const w = frac * (0.65 + 0.7 * ((Math.imul(k, 2654435761) >>> 24) / 255));
        const dm = mass[k] * Math.min(0.95, w);
        if (dm < 1e-5) continue;
        const d = mass[k] / thick[k];
        mass[k] -= dm;
        thick[k] = mass[k] / d;
        kg += dm;
      }
    }
    if (kg > 0) this.touch(i0, i1, j0, j1);
    return kg * AREA * RHO;
  }

  /** Насыпать снег холмиком. dens — относительная плотность насыпанного. */
  add(x: number, z: number, kg: number, r: number, dens = 0.45) {
    if (kg <= 0 || !this.inside(x, z)) return;
    r = Math.max(r, CELL * 1.3);
    const [i0, i1, j0, j1] = this.range(x, z, r);
    let sum = 0;
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const q = 1 - ((-HALF + i * CELL - x) ** 2 + (-HALF + j * CELL - z) ** 2) / (r * r);
        if (q > 0) sum += q * q;
      }
    if (sum <= 0) return;
    const s = kg / (sum * AREA * RHO);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const q = 1 - ((-HALF + i * CELL - x) ** 2 + (-HALF + j * CELL - z) ** 2) / (r * r);
        if (q <= 0) continue;
        const k = j * N + i, dm = s * q * q;
        this.mass[k] += dm;
        this.thick[k] += dm / dens;
      }
    this.touch(i0, i1, j0, j1);
  }

  /** Одно зерно снега: дёшево, без обхода ядра. */
  addGrain(x: number, z: number, kg: number) {
    if (!this.inside(x, z)) return;
    const i = Math.round((x + HALF) / CELL), j = Math.round((z + HALF) / CELL);
    const m = kg / (AREA * RHO);
    const put = (a: number, b: number, w: number) => {
      if (a < 0 || b < 0 || a >= N || b >= N) return;
      const k = b * N + a;
      this.mass[k] += m * w;
      this.thick[k] += (m * w) / 0.5;
    };
    put(i, j, 0.4);
    put(i + 1, j, 0.15);
    put(i - 1, j, 0.15);
    put(i, j + 1, 0.15);
    put(i, j - 1, 0.15);
    this.touch(i - 1, i + 1, j - 1, j + 1, false, false);
  }

  /** Выкопать лунку. Возвращает снятую массу, кг. */
  dig(x: number, z: number, r: number, depth: number, maxKg = Infinity) {
    const [i0, i1, j0, j1] = this.range(x, z, r);
    const cells: number[] = [], take: number[] = [];
    let kg = 0;
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const q = 1 - ((-HALF + i * CELL - x) ** 2 + (-HALF + j * CELL - z) ** 2) / (r * r);
        if (q <= 0) continue;
        const k = j * N + i, t = this.thick[k];
        if (t < 1e-4) continue;
        const dt = Math.min(t, depth * Math.min(1, q * 2.2));
        const dm = (dt * this.mass[k]) / t;
        cells.push(k, dt);
        take.push(dm);
        kg += dm * AREA * RHO;
      }
    if (kg <= 0) return 0;
    const f = Math.min(1, maxKg / kg);
    for (let n = 0; n < take.length; n++) {
      this.mass[cells[n * 2]] -= take[n] * f;
      this.thick[cells[n * 2]] -= cells[n * 2 + 1] * f;
    }
    this.touch(i0, i1, j0, j1);
    return kg * f;
  }

  /** Уплотнить до заданной плотности (прихлопнуть лопатой, утоптать). */
  pack(x: number, z: number, r: number, target: number, k = 1) {
    const [i0, i1, j0, j1] = this.range(x, z, r);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const q = 1 - ((-HALF + i * CELL - x) ** 2 + (-HALF + j * CELL - z) ** 2) / (r * r);
        if (q <= 0) continue;
        const n = j * N + i;
        const nt = this.mass[n] / target;
        if (nt < this.thick[n]) this.thick[n] = lerp(this.thick[n], nt, saturate(q * 3) * k);
      }
    this.touch(i0, i1, j0, j1);
  }

  /** Воронка от удара. Возвращает выброшенную массу. */
  crater(x: number, z: number, r: number, depth: number) {
    const out = this.dig(x, z, r, depth * 0.55);
    this.pack(x, z, r * 0.9, 0.62, 0.7);
    return out;
  }

  /** Отпечаток подошвы: пятка и носок глубже, по краям выдавленный валик. */
  footprint(x: number, z: number, yaw: number, side: number, weight = 1) {
    if (!this.inside(x, z)) return 0;
    const s = Math.sin(yaw), c = Math.cos(yaw);
    const L = 0.17, r = 0.27;
    const [i0, i1, j0, j1] = this.range(x, z, r);
    let sunk = 0, moved = 0;
    const rim: number[] = [];
    let rimW = 0;
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const dx = -HALF + i * CELL - x, dz = -HALF + j * CELL - z;
        const f = -(dx * s + dz * c); // вдоль стопы
        const l = (dx * c - dz * s) * side; // наружу
        const w = 0.062 + 0.016 * Math.sin(f * 14 + 0.6);
        const cx = l + 0.012 * Math.cos(f * 9);
        const e = Math.max(Math.abs(f) - (L - w), 0);
        const d = Math.hypot(e, cx) - w; // SDF подошвы
        const k = j * N + i;
        if (d < 0.02) {
          const press = saturate((0.02 - d) / 0.045);
          const heel = f < -0.05 ? 1.05 : f > 0.03 ? 1 : 0.94;
          const target = this.mass[k] / (0.72 * weight * heel);
          if (target < this.thick[k]) {
            const nt = lerp(this.thick[k], target, press);
            sunk = Math.max(sunk, this.thick[k] - nt);
            const shed = this.mass[k] * 0.05 * press;
            this.thick[k] = nt * 0.95;
            this.mass[k] -= shed;
            moved += shed;
          }
        } else if (d < 0.085) {
          const q = 1 - Math.abs(d - 0.045) / 0.04;
          if (q > 0) {
            rim.push(k, q);
            rimW += q;
          }
        }
      }
    if (rimW > 0 && moved > 0)
      for (let n = 0; n < rim.length; n += 2) {
        const dm = (moved * rim[n + 1]) / rimW;
        this.mass[rim[n]] += dm;
        this.thick[rim[n]] += dm / 0.4;
      }
    this.touch(i0, i1, j0, j1);
    return sunk;
  }

  /** Тепло костра растапливает снег вокруг. */
  melt(x: number, z: number, r: number, rate: number) {
    const [i0, i1, j0, j1] = this.range(x, z, r);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const q = 1 - Math.hypot(-HALF + i * CELL - x, -HALF + j * CELL - z) / r;
        if (q <= 0) continue;
        const k = j * N + i, f = Math.max(0, 1 - rate * q * q);
        this.mass[k] *= f;
        this.thick[k] *= f;
      }
    this.touch(i0, i1, j0, j1, false);
  }

  // ─────────────────────────── фоновые процессы ───────────────────────────

  /**
   * Осыпание: рыхлый снег держит откос около 55°, плотный — почти вертикальную
   * стенку. Обрабатываются только тайлы, где недавно что-то изменилось.
   */
  private relax() {
    const list = this.activeList;
    const count = Math.min(list.length, 40);
    const { base, mass, thick } = this;
    for (let n = 0; n < count; n++) {
      const t = list.shift()!;
      const tx = t % TN, tz = (t / TN) | 0;
      const i0 = tx * TILE, j0 = tz * TILE;
      const i1 = Math.min(i0 + TILE, N - 1), j1 = Math.min(j0 + TILE, N - 1);
      let moved = 0;
      for (let j = j0; j < j1; j++)
        for (let i = i0; i < i1; i++) {
          const a = j * N + i;
          for (let q = 0; q < 2; q++) {
            const b = q === 0 ? a + 1 : a + N;
            const dh = base[a] + thick[a] - base[b] - thick[b];
            const adh = dh < 0 ? -dh : dh;
            if (adh < 0.085) continue;
            const src = dh > 0 ? a : b, dst = dh > 0 ? b : a;
            const ts = thick[src];
            if (ts < 0.004) continue;
            const d = mass[src] / ts;
            const limit = d < 0.5 ? 0.09 : d < 0.62 ? 0.09 + (d - 0.5) * 1.6 : d < 0.74 ? 0.28 + (d - 0.62) * 4 : 3;
            if (adh <= limit) continue;
            const dT = Math.min((adh - limit) * 0.24, ts * 0.4);
            const dm = dT * d;
            mass[src] -= dm;
            thick[src] -= dT;
            mass[dst] += dm;
            thick[dst] += dT * 1.04;
            if (dT > moved) moved = dT;
          }
        }
      if (moved > 0.0012) {
        this.touch(i0, i1, j0, j1, false);
        this.active[t] = 14;
        list.push(t);
        // осыпь могла перейти в соседний тайл
        if (tx > 0) this.wake(t - 1);
        if (tx < TN - 1) this.wake(t + 1);
        if (tz > 0) this.wake(t - TN);
        if (tz < TN - 1) this.wake(t + TN);
      } else if (--this.active[t] > 0) list.push(t);
    }
  }
  private wake(t: number) {
    if (!this.active[t]) {
      this.active[t] = 3;
      this.activeList.push(t);
    }
  }

  /** Снегопад и позёмка: за один шаг обходим 16 строк. rate — м/с спрессованного снега. */
  snowfall(rate: number, wind: number, dt: number) {
    if (rate <= 0) return;
    const { base, mass, thick, mass0, ice } = this;
    const step = rate * dt * (N / 16);
    const k0 = clamp(step * (28 + wind * 10), 0, 0.2);
    const j0 = this.fallRow, j1 = j0 + 16;
    for (let j = Math.max(1, j0); j < Math.min(N - 1, j1); j++)
      for (let i = 1; i < N - 1; i++) {
        const a = j * N + i;
        if (mass0[a] <= 0) continue;
        const need = clamp(1 + (mass0[a] - mass[a]) * 9, 0, 2.4) * (ice[a] > 0.5 ? 0.25 : 1);
        const dm = step * need * (0.8 + Math.random() * 0.4);
        mass[a] += dm;
        let t = thick[a] + dm / 0.32;
        const h = base[a] + t;
        const avg = (base[a - 1] + thick[a - 1] + base[a + 1] + thick[a + 1] + base[a - N] + thick[a - N] + base[a + N] + thick[a + N]) / 4;
        // ветер заносит ямки
        const dT = (avg - h) * k0;
        if (t + dT > 0.002) {
          t += dT;
          mass[a] = Math.max(1e-4, mass[a] + dT * 0.36);
        }
        thick[a] = Math.max(t, mass[a]);
      }
    for (let a = 0; a < TN; a++) this.dirty[(j0 >> 5) * TN + a] = 1;
    this.fallRow = j1 >= N ? 0 : j1;
    this.colDirty = true;
  }

  step(dt: number) {
    this.relax();
    this.colTimer -= dt;
    if (this.colDirty && this.colTimer <= 0) this.rebuildCollider(false);
  }

  /** Немедленно привести физическую поверхность к текущему снегу. */
  flushCollider() {
    if (this.colDirty) this.rebuildCollider(false);
  }

  private rebuildCollider(first: boolean) {
    if (!world) return;
    const { base, mass, colHeights } = this;
    // Rapier хранит высоты по столбцам: x — столбец, z — строка
    for (let i = 0; i < COL_N; i++)
      for (let j = 0; j < COL_N; j++) {
        const k = j * COL_STEP * N + i * COL_STEP;
        colHeights[i * COL_N + j] = base[k] + mass[k];
      }
    const size = (COL_N - 1) * COL_STEP * CELL;
    const scale = { x: size, y: 1, z: size };
    if (first && !this.collider) {
      const d = RAPIER.ColliderDesc.heightfield(COL_N - 1, COL_N - 1, colHeights, scale, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES)
        .setFriction(0.75)
        .setRestitution(0)
        .setCollisionGroups(groups(G.TERRAIN, ALL & ~G.PLAYER))
        .setTranslation(-HALF + size / 2, 0, -HALF + size / 2);
      this.collider = world.createCollider(d);
    } else {
      this.collider.setShape(new RAPIER.Heightfield(COL_N - 1, COL_N - 1, colHeights, scale, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES));
    }
    this.colDirty = false;
    this.colTimer = 0.12;
  }

  // ─────────────────────────── GPU ───────────────────────────

  private commitTiles() {
    const { base, mass, thick, ice, texData, dirty } = this;
    const out: number[] = [];
    for (let t = 0; t < dirty.length; t++) {
      if (!dirty[t]) continue;
      dirty[t] = 0;
      out.push(t);
      const i0 = (t % TN) * TILE, j0 = ((t / TN) | 0) * TILE;
      for (let j = j0; j < j0 + TILE; j++) {
        let k = j * N + i0, p = k * 4;
        for (let i = 0; i < TILE; i++, k++, p += 4) {
          const th = thick[k];
          texData[p] = base[k] + th;
          texData[p + 1] = th > 0.002 ? clamp((mass[k] / th - 0.36) * 1.9, 0, 1) : 1;
          texData[p + 2] = th;
          texData[p + 3] = ice[k];
        }
      }
    }
    return out;
  }

  /** Отправляем на видеокарту только изменившиеся тайлы 2×2 м. */
  upload(renderer: THREE.WebGLRenderer) {
    const tiles = this.commitTiles();
    if (this.fullUpload) {
      this.fullUpload = false;
      this.tex.needsUpdate = true;
      renderer.initTexture(this.tex);
      return;
    }
    if (!tiles.length) return;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const glTex = (renderer.properties.get(this.tex) as { __webglTexture?: WebGLTexture }).__webglTexture;
    if (!glTex) return;
    renderer.state.activeTexture(gl.TEXTURE0);
    renderer.state.bindTexture(gl.TEXTURE_2D, glTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, N);
    // склеиваем соседние тайлы строки в один вызов
    for (let n = 0; n < tiles.length; ) {
      let m = n + 1;
      while (m < tiles.length && tiles[m] === tiles[m - 1] + 1 && tiles[m] % TN !== 0) m++;
      const x = (tiles[n] % TN) * TILE, y = ((tiles[n] / TN) | 0) * TILE;
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, (m - n) * TILE, TILE, gl.RGBA, gl.FLOAT, this.texData);
      n = m;
    }
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
  }

  /** Свежая неровность для случайного выбора места. */
  randomSpot(r0: number, r1: number) {
    const a = rand(Math.PI * 2), r = rand(r0, r1);
    return { x: Math.cos(a) * r, z: Math.sin(a) * r };
  }
}
