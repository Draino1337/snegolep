import * as THREE from 'three';
import { clamp, rand } from '../core/util';
import type { SnowBody } from '../snow/bodies';
import type { SnowField } from '../snow/field';
import type { Fx } from '../snow/fx';
import type { Ball } from '../snow/projectiles';
import { BOUND, SPOTS, iceMask } from '../world/terrain';
import type { Trees } from '../world/trees';
import type { Player } from './player';
import { type Kind, Snowman, Snowmen } from './snowman';

export type Phase = 'off' | 'prep' | 'fight' | 'over';

/** Бой волнами. Вместо здоровья — тепло: снежки студят, костёр греет. */
export class Battle {
  phase: Phase = 'off';
  wave = 0;
  heat = 100;
  score = 0;
  combo = 0;
  timer = 0;
  hits = 0;
  heads = 0;
  thrown = 0;
  best = 0;
  private comboT = 0;
  private queue: Kind[] = [];
  private spawnT = 0;
  onChange: ((what: string, data?: unknown) => void) | null = null;

  constructor(private men: Snowmen, private player: Player, private field: SnowField, private trees: Trees, private fx: Fx) {
    try { this.best = Number(localStorage.getItem('snegolep-best')) || 0; } catch { /* хранилище недоступно */ }
  }

  start() {
    this.men.clear(1);
    this.wave = 0;
    this.heat = 100;
    this.score = this.combo = this.hits = this.heads = this.thrown = 0;
    this.prep(9);
  }
  stop() {
    this.phase = 'off';
    this.queue = [];
    this.men.clear(1);
  }
  private prep(t: number) {
    this.phase = 'prep';
    this.timer = t;
    this.wave++;
    this.onChange?.('prep');
  }
  skip() {
    if (this.phase === 'prep') this.timer = Math.min(this.timer, 0.05);
  }

  private compose(w: number): Kind[] {
    const out: Kind[] = [];
    const add = (k: Kind, n: number) => { for (let i = 0; i < n; i++) out.push(k); };
    add('usual', Math.min(5, 1 + Math.floor(w * 0.75)));
    if (w >= 2) add('kid', Math.min(5, Math.floor(w / 2) + (w % 3 === 0 ? 1 : 0)));
    if (w >= 3) add('sniper', Math.min(3, Math.floor(w / 3)));
    if (w >= 4) add('brute', Math.min(3, Math.floor((w - 1) / 3)));
    return out.sort(() => Math.random() - 0.5);
  }

  private spot() {
    const p = this.player.pos;
    for (let i = 0; i < 60; i++) {
      const a = rand(6.28), r = rand(12, 20), x = p.x + Math.cos(a) * r, z = p.z + Math.sin(a) * r;
      if (Math.abs(x) > BOUND - 3 || Math.abs(z) > BOUND - 3 || iceMask(x, z) > 0.01) continue;
      if (Math.hypot(x - SPOTS.cabin.x, z - SPOTS.cabin.z) < 5.5 || Math.hypot(x - SPOTS.range.x, z - SPOTS.range.z) < 3 || Math.hypot(x - SPOTS.fire.x, z - SPOTS.fire.z) < 3) continue;
      if (this.trees.list.some((t) => Math.hypot(x - t.x, z - t.z) < 1.7) || this.men.list.some((m) => Math.hypot(x - m.pos.x, z - m.pos.z) < 2.2)) continue;
      return { x, z };
    }
    return { x: 2, z: 2 };
  }

  update(dt: number) {
    if (this.phase === 'off' || this.phase === 'over') return;
    this.comboT -= dt;
    if (this.comboT <= 0 && this.combo) { this.combo = 0; this.onChange?.('combo'); }
    const fd = Math.hypot(this.player.pos.x - SPOTS.fire.x, this.player.pos.z - SPOTS.fire.z);
    const warm = fd < 3.6 ? 7 : this.phase === 'prep' ? 3 : 0.7;
    this.heat = clamp(this.heat + warm * dt, 0, 100);

    if (this.phase === 'prep') {
      this.timer -= dt;
      if (this.timer <= 0) {
        this.phase = 'fight';
        this.queue = this.compose(this.wave);
        this.spawnT = 0;
        this.fx.sound?.('wave', null, 0.8);
        this.onChange?.('fight');
      }
      return;
    }
    this.spawnT -= dt;
    if (this.queue.length && this.spawnT <= 0 && this.men.count(1) < 7) {
      const s = this.spot();
      this.men.spawn(this.queue.shift()!, s.x, s.z, 1);
      this.spawnT = rand(0.7, 1.7);
      this.onChange?.('count');
    }
    if (!this.queue.length && this.men.count(1) === 0) {
      this.score += 150 * this.wave;
      this.heat = Math.min(100, this.heat + 25);
      this.fx.sound?.('chime', null, 0.9);
      this.onChange?.('clear');
      this.prep(18);
    }
  }

  get left() {
    return this.queue.length + this.men.count(1);
  }

  /** Попадание по комьям хулигана. */
  scored(b: Ball, t: SnowBody) {
    const man = t.owner as Snowman | null;
    if (!b.byPlayer || !man || man.team !== 1) return null;
    this.hits++;
    this.combo++;
    this.comboT = 4.5;
    const head = !t.up && !!t.down;
    if (head) this.heads++;
    const pts = Math.round((head ? 25 : 10) * (1 + Math.min(this.combo - 1, 9) * 0.15));
    this.score += pts;
    this.onChange?.('hit', { head, pts, combo: this.combo });
    return { head, pts };
  }
  defeated(m: Snowman, byPlayer: boolean) {
    if (m.team !== 1 || this.phase !== 'fight') return;
    const pts = Math.round(m.spec.score * (byPlayer ? 1 + Math.min(this.combo, 10) * 0.1 : 0.5));
    this.score += pts;
    this.onChange?.('defeat', { name: m.spec.name, pts, byPlayer });
  }

  /** Снежок летит в игрока. */
  playerHit = (b: Ball) => {
    if (b.team === 0 || this.phase !== 'fight') return false;
    const p = this.player.pos, y = clamp(b.p.y, p.y + 0.3, p.y + 1.55 - this.player.crouch * 0.7);
    if (Math.hypot(b.p.x - p.x, b.p.y - y, b.p.z - p.z) > 0.3 + b.r) return false;
    const E = 0.5 * b.mass * b.v.lengthSq();
    const face = b.p.y > p.y + 1.25;
    const dmg = clamp(4 + E * 0.16, 4, 26) * (face ? 1.35 : 1);
    this.heat -= dmg;
    this.player.vel.x += b.v.x * b.mass * 0.28;
    this.player.vel.z += b.v.z * b.mass * 0.28;
    this.player.shake = Math.min(1.4, this.player.shake + 0.4 + E / 90);
    this.fx.burst(b.p, new THREE.Vector3(-b.v.x, 2, -b.v.z).normalize(), { grains: 40, powder: 8, speed: 1.6, kg: b.mass, spread: b.r });
    this.fx.sound?.('hurt', null, clamp(0.5 + E / 90, 0.5, 1));
    this.combo = 0;
    this.onChange?.('hurt', { face, dmg, from: b.v.clone() });
    if (this.heat <= 0) {
      this.heat = 0;
      this.phase = 'over';
      if (this.score > this.best) {
        this.best = this.score;
        try { localStorage.setItem('snegolep-best', String(this.best)); } catch { /* хранилище недоступно */ }
      }
      this.fx.sound?.('lose', null, 0.9);
      this.onChange?.('over');
    }
    return true;
  };
}
