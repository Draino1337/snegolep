/** Сценарии для ручной проверки в режиме разработки (в сборку не попадают). */
/* eslint-disable @typescript-eslint/no-explicit-any */
export function install(T: any) {
  const w = window as any, V = T.THREE.Vector3;
  w.T = T;
  w.autoFight = (n: number) => autoFight(T, n);
  w.hitsToKill = () => hitsToKill(T);
  w.towerTest = (r: any) => towerTest(T, r);
  w.tap = (c: string, n = 2) => { T.input.press(c); T.run(1); T.input.release(c); T.run(n); };
  w.lookAt = (p: any) => { const e = T.player.eye(); T.player.yaw = Math.atan2(-(p.x - e.x), -(p.z - e.z)); T.player.pitch = Math.atan2(p.y - e.y, Math.hypot(p.x - e.x, p.z - e.z)); };
  w.roll = (x: number, z: number, yaw: number, R: number) => {
    T.input.clear(); T.player.spawn(x, z, yaw); T.tools.select('throw'); T.run(5); w.tap('KeyF', 25);
    const b = T.bodies.list[T.bodies.list.length - 1];
    T.input.press('Mouse0'); T.input.press('KeyW');
    for (let i = 0; i < 900 && !b.dead && b.R < R; i++) T.run(1);
    T.input.clear(); T.run(20);
    return b;
  };
  w.put = (B: any, A: any) => {
    w.lookAt(B.curP); T.run(3); w.tap('KeyE', 10);
    const c = !!T.tools.carry;
    T.player.spawn(A.curP.x + 0.4, A.curP.z + 1.55, 0); w.lookAt(A.stack().at(-1).curP); T.run(90);
    const p = !!T.tools.place; w.tap('KeyE', 50);
    return [c, p, A.stack().length];
  };
  /** Готовый снеговик через настоящие механики сборки, лицом к +Z. */
  w.build = (x: number, z: number, R = [0.47, 0.34, 0.24], dress = true) => {
    const parts: any[] = [];
    R.forEach((r, i) => {
      const y = i ? parts[i - 1].curP.y + (R[i - 1] + r) * 0.86 : T.field.height(x, z) + r * 0.7;
      const b = T.bodies.create(new V(x, y, z), r, true);
      if (i) T.bodies.link(parts[i - 1], b);
      parts.push(b);
    });
    if (dress) T.men.dress(parts, 'hat', false);
    return parts;
  };
  w.view = (x: number, z: number, p: any) => { T.input.clear(); T.player.spawn(x, z, 0); w.lookAt(p); T.run(25); w.lookAt(p); T.run(5); };
}

/** Автобой: целимся с упреждением и бросаем, считаем попадания. */
export function autoFight(T: any, frames: number) {
  const log = { thrown: 0, start: T.battle.score, hits: T.battle.hits, heat: T.battle.heat };
  let hold = 0;
  for (let i = 0; i < frames; i++) {
    const foes = T.men.list.filter((m: any) => m.team === 1 && m.born > 1);
    foes.sort((a: any, b: any) => a.pos.distanceTo(T.player.pos) - b.pos.distanceTo(T.player.pos));
    const f = foes[0];
    if (f && T.mode() === 'play') {
      const p = f.parts[Math.min(1, f.parts.length - 1)].curP, d = p.distanceTo(T.player.pos);
      (window as any).lookAt({ x: p.x, y: p.y + d * d * 0.0062, z: p.z });
      if (hold === 0) { T.input.press('Mouse0'); hold = 1; }
      else if (T.tools.charge > 0.93) { T.input.release('Mouse0'); log.thrown++; hold = -16; }
      else if (hold < 0) hold++;
    }
    T.run(1);
  }
  T.input.clear();
  return { ...log, score: T.battle.score, hits: T.battle.hits - log.hits, heads: T.battle.heads, heat: Math.round(T.battle.heat), lost: Math.round(log.heat - T.battle.heat), wave: T.battle.wave, phase: T.battle.phase, left: T.battle.left };
}
/** Сколько полных бросков по центру выдерживает каждый вид хулигана. */
export function hitsToKill(T: any) {
  const V = T.THREE.Vector3, out: any = {};
  T.battle.stop();
  for (const kind of ['usual', 'kid', 'brute', 'sniper'])
    for (const part of ['head', 'mid']) {
      const m = T.men.spawn(kind, 2, 2, 1);
      T.run(50);
      let n = 0;
      while (n < 30 && T.men.list.includes(m)) {
        const live = m.parts.filter((p: any) => !p.dead), t = part === 'head' ? live[live.length - 1] : live[Math.min(1, live.length - 1)];
        const from = t.curP.clone().add(new V(0, 0.6, 6));
        T.balls.launch(from, T.balls.aim(from, t.curP, 21, 0.06, 420), 0.06, 420, 0, true, null, new V());
        n++;
        T.run(45);
      }
      out[kind + ' ' + part] = n;
      T.men.clear(1); T.bodies.clear(); T.fx.clear();
    }
  return out;
}
/** Скатать, собрать и подождать: ровно ли стоит. Возвращает наклон в градусах по времени. */
export function towerTest(T: any, runs: [number, number, number][][]) {
  const w = window as any, Q = T.THREE.Quaternion, out: any[] = [];
  for (const [a, b, c] of runs) {
    const A = w.roll(...a, 0.45), B = w.roll(...b, 0.33), r = [w.put(B, A)[2]];
    const q = A.body.rotation(), q0 = new Q(q.x, q.y, q.z, q.w);
    const C = w.roll(...c, 0.235);
    r.push(w.put(C, A)[2]);
    T.player.spawn(24, 24, 0);
    const t: number[] = [];
    for (let i = 0; i < 5; i++) { T.run(120); const z = A.body.rotation(); t.push(+(q0.angleTo(new Q(z.x, z.y, z.z, z.w)) * 57.3).toFixed(2)); }
    out.push({ stack: r, tilt: t, asleep: A.body.isSleeping(), at: [+A.curP.x.toFixed(1), +A.curP.z.toFixed(1)] });
    w.towers = (w.towers ?? []).concat([[A, B, C]]);
  }
  return out;
}
