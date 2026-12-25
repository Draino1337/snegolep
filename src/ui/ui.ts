import * as THREE from 'three';
import { clamp, noise2, plural, rand } from '../core/util';
import type { Input } from '../core/input';
import type { Battle } from '../game/battle';
import { TOOLS, type Tool, type Tools } from '../game/tools';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const svg = (p: string) => `<svg viewBox="0 0 36 36" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const ICONS: Record<Tool, [string, string]> = {
  throw: ['Снежок', svg('<circle cx="23" cy="14" r="8" fill="#fff"/><path d="M4 22c4-1 6-2 9-5M7 29c5-1 8-3 11-6M3 14c3 0 6-1 8-2"/>')],
  roll: ['Ком', svg('<circle cx="21" cy="17" r="11.5" fill="#fff"/><path d="M2 30.500h32M15 13c1.500-2.500 4-4 7-4M27 20c-.6 1.700-1.700 3-3 4"/>')],
  sculpt: ['Лепка', svg('<path fill="#fff" d="M11 32c-3-4-6-9-6-12 0-2 2.500-2.500 4-.5l2 3V9c0-3 4-3 4 0v-2c0-3 4-3 4 0v2c0-3 4-3 4 0v2c0-2.500 4-2.500 4 0v10c0 5-2 8-4 11z"/>')],
  shovel: ['Лопата', svg('<path d="M30 6 17 19M27 3l6 6"/><path fill="#c4212e" stroke="#10293f" d="m14 16 6 6-4 8c-2 3-7 4-11 1-3-4-2-9 1-11z"/>')],
  decor: ['Наряд', svg('<path fill="#ff7a2f" d="M6 31C8 22 13 14 19 11l6 6c-3 6-10 12-19 14z"/><path d="m14 18 3 3M22 13c0-4 2-7 5-9M23 14c3-3 6-4 10-3M11 24l2 2"/>')],
};
const KEYS: [string[], string][] = [
  [['W', 'A', 'S', 'D'], 'Идти, Shift — бежать, пробел — прыжок'],
  [['ЛКМ'], 'Зачерпнуть снег, замахнуться и бросить'],
  [['ПКМ'], 'Уплотнить снежок: летит дальше, бьёт сильнее'],
  [['F'], 'Положить снежок и катать из него ком'],
  [['E'], 'Поднять ком и поставить на другой'],
  [['1', '–', '5'], 'Снежок, ком, лепка, лопата, наряд'],
  [['G'], 'Оживить готового снеговика'],
  [['T'], 'Сменить время суток'],
  [['P'], 'Сфотографировать двор'],
  [['Esc'], 'Меню и настройки'],
];

const KEYS_TOUCH: [string[], string][] = [
  [['Стик'], 'Идти, до упора — бежать'],
  [['Экран'], 'Веди пальцем, чтобы осмотреться'],
  [['Действие'], 'Снежок: держи и отпусти. Ком: держи и иди вперёд'],
  [['Второе'], 'Уплотнить, соскоблить, прихлопнуть'],
  [['E'], 'Поднять ком и поставить на другой'],
];

export const QUESTS = [
  { id: 'big', text: 'Скатай ком шириной 80 см' },
  { id: 'two', text: 'Поставь на него ком поменьше' },
  { id: 'three', text: 'Добавь голову' },
  { id: 'face', text: 'Прикрепи глаза, морковку и руку' },
  { id: 'alive', text: 'Оживи снеговика' },
  { id: 'cans', text: 'Сбей снежками все банки' },
] as const;
export type QuestId = (typeof QUESTS)[number]['id'];

interface Drop { x: number; y: number; r: number; img: HTMLCanvasElement; rot: number; v: number; a: number; age: number }

/** Шлепок снега: порог по шуму даёт рваный край, градиент высоты — объём. */
function splatSprite(seed: number) {
  const S = 256, h = new Float32Array(S * S), c = document.createElement('canvas');
  c.width = c.height = S;
  for (let y = 0; y < S; y++)
    for (let x = 0; x < S; x++) {
      const u = (x / S) * 2 - 1, v = (y / S) * 2 - 1, r = Math.hypot(u, v), a = Math.atan2(v, u);
      const rays = 0.2 * noise2(Math.cos(a) * 2.6 + seed, Math.sin(a) * 2.6) + 0.12 * noise2(Math.cos(a) * 7, Math.sin(a) * 7 + seed);
      const lumps = 0.3 * noise2(u * 5 + seed, v * 5) + 0.2 * noise2(u * 13, v * 13 + seed) + 0.1 * noise2(u * 31 + seed, v * 31);
      const far = clamp((r - 0.25) / 0.5, 0, 1);
      h[y * S + x] = 0.60 + rays * far * 0.8 - r * 1.05 + lumps * (0.45 + r * 0.8);
    }
  const g = c.getContext('2d')!, d = g.createImageData(S, S);
  for (let y = 1; y < S - 1; y++)
    for (let x = 1; x < S - 1; x++) {
      const k = y * S + x, q = h[k];
      const edge = clamp(q / 0.05, 0, 1), rim = clamp(1 - Math.hypot(x / 128 - 1, y / 128 - 1), 0, 0.06) / 0.06;
      const l = clamp(0.86 + (h[k + 1] - h[k - 1] + h[k + S] - h[k - S]) * 1.7 + Math.min(q, 0.4) * 0.3, 0.5, 1);
      d.data.set([255 * Math.min(1, l * 0.98), 255 * Math.min(1, l * 1.005), 255 * Math.min(1, 0.22 + l * 0.8), 250 * edge * rim * clamp(0.72 + q, 0, 1)], k * 4);
    }
  g.putImageData(d, 0, 0);
  return c;
}
let SPRITES: HTMLCanvasElement[] = [];

export class UI {
  done = new Set<QuestId>();
  private bannerT = 0;
  private splats: Drop[] = [];
  private sctx = $<HTMLCanvasElement>('splat').getContext('2d')!;
  private last: Record<string, string> = {};

  constructor() {
    SPRITES = [1, 5, 9, 14].map(splatSprite);
    $('tools').innerHTML = TOOLS.map((t, i) => `<button data-t="${t}" aria-label="${ICONS[t][0]}">${ICONS[t][1]}<span>${i + 1}</span><em>${ICONS[t][0]}</em></button>`).join('');
    $('keys').innerHTML = KEYS.map(([k, d]) => `<dt>${k.map((x) => (x === '–' ? '–' : `<kbd>${x}</kbd>`)).join(' ')}</dt><dd>${d}</dd>`).join('');
    this.quests();
    const tabs = ['keys', 'world', 'opts'];
    tabs.forEach((t) => ($('tab-' + t).onclick = () => tabs.forEach((q) => {
      $('tab-' + q).setAttribute('aria-selected', String(q === t));
      $('p-' + q).hidden = q !== t;
    })));
    addEventListener('resize', () => this.resize());
    this.resize();
  }
  /** Подсказки на телефоне — это кнопки: клавиш там нет. */
  useTouch(input: Input) {
    this.touch = true;
    $('keys').innerHTML = KEYS_TOUCH.map(([k, d]) => `<dt><kbd>${k[0]}</kbd></dt><dd>${d}</dd>`).join('');
    let code = '';
    $('prompts').addEventListener('pointerdown', (e) => {
      code = (e.target as HTMLElement).dataset.k ?? '';
      if (code) input.press(code);
    });
    addEventListener('pointerup', () => { if (code) input.release(code); code = ''; });
  }
  private touch = false;

  resize() {
    const c = this.sctx.canvas;
    c.width = innerWidth;
    c.height = innerHeight;
  }

  private set(id: string, html: string) {
    if (this.last[id] === html) return;
    this.last[id] = html;
    $(id).innerHTML = html;
  }

  quests() {
    let now = false;
    this.set('quests', QUESTS.map((q) => {
      const d = this.done.has(q.id), n = !d && !now;
      if (n) now = true;
      return `<li class="${d ? 'done' : n ? 'now' : ''}">${q.text}</li>`;
    }).join(''));
  }
  complete(id: QuestId) {
    if (this.done.has(id)) return false;
    this.done.add(id);
    this.quests();
    return true;
  }

  toast(s: string) {
    const box = $('toasts');
    if (box.lastElementChild?.textContent === s) return;
    const p = document.createElement('p');
    p.textContent = s;
    box.append(p);
    while (box.children.length > 3) box.firstElementChild!.remove();
    setTimeout(() => p.classList.add('out'), 2800);
    setTimeout(() => p.remove(), 3300);
  }
  banner(title: string, sub = '', t = 2.6) {
    const b = $('banner');
    b.textContent = title;
    if (sub) {
      const s = document.createElement('small');
      s.textContent = sub;
      b.append(s);
    }
    b.classList.add('on');
    this.bannerT = t;
  }
  hitmark(head: boolean) {
    const h = $('hitmark');
    h.className = '';
    void h.offsetWidth;
    h.className = head ? 'on head' : 'on';
  }
  hurtFrom(angle: number) {
    const a = $('arrow');
    a.style.transform = `rotate(${angle}rad)`;
    a.style.transition = 'none';
    a.style.opacity = '1';
    requestAnimationFrame(() => { a.style.transition = ''; a.style.opacity = '0'; });
  }

  /** Снежок в лицо: рваный ком на «стекле», потом сползает. */
  faceSplat(power: number) {
    const w = innerWidth, h = innerHeight, m = Math.min(w, h);
    const add = (x: number, y: number, r: number) => this.splats.push({ x, y, r, img: SPRITES[(Math.random() * SPRITES.length) | 0], rot: rand(6.283), v: 0, a: 1, age: 0 });
    const cx = w * rand(0.3, 0.7), cy = h * rand(0.28, 0.6);
    add(cx, cy, m * (0.13 + power * 0.22));
    for (let i = 0; i < 3 + power * 5; i++) {
      const a = rand(6.283), d = m * rand(0.16, 0.5) * (0.6 + power * 0.5);
      add(cx + Math.cos(a) * d, cy + Math.sin(a) * d, m * rand(0.018, 0.06));
    }
    if (this.splats.length > 34) this.splats.splice(0, this.splats.length - 34);
  }

  private drawSplats(dt: number) {
    const c = this.sctx;
    if (!this.splats.length) return;
    c.clearRect(0, 0, c.canvas.width, c.canvas.height);
    for (const s of this.splats) {
      s.age += dt;
      if (s.age > 0.35) s.v += dt * (30 + s.r * 0.3);
      s.y += s.v * dt;
      s.a = clamp(1 - (s.age - 0.9) / 1.5, 0, 1);
      c.save();
      c.translate(s.x, s.y);
      c.scale(1, 1 + s.v / 260);
      c.rotate(s.rot);
      c.globalAlpha = s.a;
      c.drawImage(s.img, -s.r, -s.r, s.r * 2, s.r * 2);
      c.restore();
    }
    this.splats = this.splats.filter((s) => s.a > 0);
    if (!this.splats.length) c.clearRect(0, 0, c.canvas.width, c.canvas.height);
  }

  update(dt: number, tools: Tools, battle: Battle) {
    if (this.bannerT > 0 && (this.bannerT -= dt) <= 0) $('banner').classList.remove('on');
    this.drawSplats(dt);
    for (const b of $('tools').children) b.setAttribute('aria-pressed', String((b as HTMLElement).dataset.t === tools.tool));
    if (this.touch) this.set('prompts', tools.prompts.filter(([k]) => /^[A-Z]( [A-Z])?$/.test(k) && k !== 'E').map(([k, l]) => `<button data-k="Key${k.slice(-1)}">${l}</button>`).join(''));
    else this.set('prompts', tools.prompts.map(([k, l]) => `<span>${k === '·' ? '' : k.split(' ').map((q) => `<kbd>${q}</kbd>`).join('')}${l}</span>`).join(''));
    this.set('info', tools.info);
    const ch = tools.charge;
    $('cross').classList.toggle('on', ch > 0);
    $('arc').style.strokeDasharray = `${(ch * 100).toFixed(1)} 200`;
    let held = '';
    if (tools.tool === 'throw' && tools.kg > 0) {
      const d = tools.dens, w = d < 340 ? 'Рыхлый' : d < 480 ? 'Крепкий' : d < 600 ? 'Плотный' : 'Ледышка';
      held = `<b>${w}</b>${Math.round(tools.kg * 1000)} г<div class="m"><i style="width:${clamp(((d - 280) / 420) * 100, 4, 100).toFixed(0)}%"></i></div>`;
    } else if (tools.tool === 'shovel' && tools.shovelKg > 0) held = `<b>${tools.shovelKg.toFixed(1).replace('.', ',')} кг</b>на лопате`;
    this.set('held', held);

    const on = battle.phase !== 'off';
    $('battle').hidden = !on;
    $('quests').hidden = on || this.done.size === QUESTS.length;
    $('frost').style.opacity = on ? String(clamp((62 - battle.heat) / 62, 0, 0.95).toFixed(2)) : '0';
    if (on) {
      $('heat').style.width = battle.heat.toFixed(0) + '%';
      $('heat').parentElement!.parentElement!.classList.toggle('cold', battle.heat < 35);
      this.set('wave', battle.phase === 'prep' ? `Волна ${battle.wave} через ${Math.ceil(battle.timer)} с` : `Волна ${battle.wave}, ${plural(battle.left, 'остался', 'осталось', 'осталось')} ${battle.left}`);
      this.set('score', battle.score + (battle.combo > 1 ? ` ×${battle.combo}` : ''));
    }
  }

  gameOver(b: Battle) {
    const waves = b.wave - 1;
    $('over-t').textContent = waves > 0 ? `Ты отбил ${waves} ${plural(waves, 'волну', 'волны', 'волн')}. Рекорд: ${b.best}.` : 'Первая волна оказалась сильнее. Держись у костра: там теплее.';
    $('over-s').innerHTML = ([['Очки', b.score], ['Попаданий', b.hits], ['В голову', b.heads]] as const).map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');
    $('over').hidden = false;
  }
}

/** Сенсорное управление: левый стик, взгляд пальцем, кнопки действий. */
export function setupTouch(input: Input, canvas: HTMLElement, onMenu: () => void) {
  if (!matchMedia('(pointer: coarse)').matches || !('ontouchstart' in window)) return;
  input.touch = true;
  document.body.classList.add('is-touch');
  const st = $('stick'), nub = st.firstElementChild as HTMLElement;
  const mv = (e: PointerEvent) => {
    const r = st.getBoundingClientRect(), x = clamp((e.clientX - r.left - 64) / 50, -1, 1), y = clamp((e.clientY - r.top - 64) / 50, -1, 1);
    input.stick.x = x;
    input.stick.y = -y;
    nub.style.transform = `translate(${x * 36}px, ${y * 36}px)`;
  };
  st.onpointerdown = (e) => { st.setPointerCapture(e.pointerId); mv(e); };
  st.onpointermove = (e) => st.hasPointerCapture(e.pointerId) && mv(e);
  st.onpointerup = st.onpointercancel = () => { input.stick.x = input.stick.y = 0; nub.style.transform = ''; };
  const last = new Map<number, [number, number]>();
  canvas.addEventListener('pointerdown', (e) => last.set(e.pointerId, [e.clientX, e.clientY]));
  canvas.addEventListener('pointermove', (e) => {
    const p = last.get(e.pointerId);
    if (!p) return;
    input.lookX += (e.clientX - p[0]) * 0.0052 * input.sens;
    input.lookY += (e.clientY - p[1]) * 0.0052 * input.sens;
    last.set(e.pointerId, [e.clientX, e.clientY]);
  });
  for (const n of ['pointerup', 'pointercancel'] as const) canvas.addEventListener(n, (e) => last.delete(e.pointerId));
  const bind = (id: string, code: string) => {
    const b = $(id);
    b.onpointerdown = (e) => { e.preventDefault(); b.setPointerCapture(e.pointerId); input.press(code); last.set(e.pointerId, [e.clientX, e.clientY]); };
    b.onpointermove = (e) => {
      const p = last.get(e.pointerId);
      if (!p) return;
      input.lookX += (e.clientX - p[0]) * 0.0045;
      input.lookY += (e.clientY - p[1]) * 0.0045;
      last.set(e.pointerId, [e.clientX, e.clientY]);
    };
    b.onpointerup = b.onpointercancel = (e) => { input.release(code); last.delete(e.pointerId); };
  };
  bind('t-a', 'Mouse0');
  bind('t-b', 'Mouse2');
  bind('t-e', 'KeyE');
  bind('t-j', 'Space');
  $('t-menu').onclick = onMenu;
}
export { $, THREE };
