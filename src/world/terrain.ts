import { clamp, fbm2, lerp, noise2, ridged2, smoothstep } from '../core/util';

/** Ключевые места двора (координаты в метрах, центр двора — 0,0). */
export const SPOTS = {
  tree: { x: 0, z: -11 },
  cabin: { x: -17.5, z: -17, yaw: 0.62 },
  pond: { x: 16.5, z: 12, r: 8.6 },
  hill: { x: -15.5, z: 17, r: 13.5, h: 5.2 },
  range: { x: 13, z: -13, yaw: -0.72 },
  fire: { x: -8.4, z: -7.2 },
} as const;

/** Граница, за которую не выпускаем игрока и комья. */
export const BOUND = 29;

export const POND_LEVEL = -0.32;

function pondDist(x: number, z: number) {
  const p = SPOTS.pond;
  const dx = x - p.x, dz = z - p.z;
  const a = Math.atan2(dz, dx);
  const wob = 1 + 0.1 * Math.sin(a * 2 + 0.6) + 0.06 * Math.sin(a * 3 - 1.1) + 0.03 * Math.sin(a * 5);
  return Math.hypot(dx, dz) / (p.r * wob);
}

/** 1 — лёд, 0 — берег. */
export function iceMask(x: number, z: number) {
  return 1 - smoothstep(0.94, 1.0, pondDist(x, z));
}

const flat = (x: number, z: number, cx: number, cz: number, r0: number, r1: number) =>
  1 - smoothstep(r0, r1, Math.hypot(x - cx, z - cz));

/** Высота твёрдой земли под снегом. */
export function groundHeight(x: number, z: number) {
  const r = Math.hypot(x, z);
  let h = fbm2(x * 0.045 + 3, z * 0.045 - 7, 3) * 0.95;

  const f = Math.max(
    flat(x, z, SPOTS.cabin.x, SPOTS.cabin.z, 5, 10),
    flat(x, z, SPOTS.range.x, SPOTS.range.z, 3, 7),
    flat(x, z, SPOTS.fire.x, SPOTS.fire.z, 2.5, 6),
    flat(x, z, SPOTS.tree.x, SPOTS.tree.z, 3, 7),
  );
  h = lerp(h, 0.05, f * 0.92);

  // Горка: пологий вход, крутой спуск к центру двора
  const hl = SPOTS.hill;
  const hd = Math.hypot(x - hl.x, z - hl.z) / hl.r;
  if (hd < 1) {
    const s = 1 - hd;
    h += hl.h * (s * s * (3 - 2 * s)) * (1 + 0.06 * noise2(x * 0.2, z * 0.2));
  }

  // Предгорья за пределами двора
  const far = smoothstep(31, 150, r);
  if (far > 0) {
    h += far * (7 + 11 * fbm2(x * 0.013, z * 0.013, 4) + 9 * ridged2(x * 0.006 + 5, z * 0.006, 4));
    const mt = smoothstep(170, 520, r);
    h += mt * (16 + 104 * ridged2(x * 0.0031 + 9, z * 0.0031 + 2, 6));
  }

  // Чаша пруда
  const pd = pondDist(x, z);
  if (pd < 1.45) {
    const k = 1 - smoothstep(1.0, 1.45, pd);
    h = lerp(h, POND_LEVEL + (pd > 1 ? (pd - 1) * 0.35 : 0), k);
  }
  return h;
}

/** Масса снега в метрах «спрессованной» толщины (плотность 500 кг/м³ = 1). */
export function initialSnow(x: number, z: number) {
  let m = 0.155 + 0.05 * fbm2(x * 0.09 + 20, z * 0.09, 3) + 0.018 * noise2(x * 0.45, z * 0.2);
  const ice = iceMask(x, z);
  if (ice > 0) {
    // ветер сдувает снег со льда, остаются языки позёмки
    const drift = clamp(fbm2(x * 0.22 + 4, z * 0.5, 4) * 0.06 - 0.004, 0, 0.05);
    const rim = smoothstep(0.7, 1.0, pondDist(x, z)) * 0.03;
    m = lerp(m, drift + rim, ice);
  }
  const fd = Math.hypot(x - SPOTS.fire.x, z - SPOTS.fire.z);
  m *= smoothstep(0.55, 2.3, fd);
  return Math.max(0, m);
}

export const FRESH = 0.36; // относительная плотность лежащего рыхлого снега
