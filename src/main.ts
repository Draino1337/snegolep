import './style.css';
import * as THREE from 'three';
import { Audio } from './core/audio';
import { Input } from './core/input';
import { STEP, events, initPhysics, world } from './core/physics';
import { type Quality, View } from './core/render';
import { clamp, damp, lerp, plural, rand, saturate } from './core/util';
import { Battle } from './game/battle';
import { DecorSystem, decorDef } from './game/decor';
import { Hands } from './game/hands';
import { Player } from './game/player';
import { type Target, Snowmen } from './game/snowman';
import { type Tool, Tools, rate } from './game/tools';
import { type SnowBody, SnowBodies } from './snow/bodies';
import { SnowField } from './snow/field';
import { FieldMesh } from './snow/fieldMesh';
import { Fx } from './snow/fx';
import { snowUniforms } from './snow/material';
import { Projectiles } from './snow/projectiles';
import { $, UI, setupTouch } from './ui/ui';
import { Sky } from './world/sky';
import { Snowfall } from './world/snowfall';
import { SPOTS } from './world/terrain';
import { Trees } from './world/trees';
import { Yard } from './world/yard';

const progress = async (p: number, t: string) => {
  $('bar').style.width = p + '%';
  $('load-text').textContent = t;
  await new Promise((r) => setTimeout(r, 16));
};

const WEATHER = {
  clear: { name: 'Ясно', cloud: 0.05, fall: 0, wind: 1.2, fog: 0.0021 },
  snow: { name: 'Снег', cloud: 0.62, fall: 0.42, wind: 1.9, fog: 0.0065 },
  storm: { name: 'Метель', cloud: 1, fall: 1, wind: 7.5, fog: 0.026 },
} as const;
type Weather = keyof typeof WEATHER;

async function boot() {
  await progress(8, 'Замораживаем физику…');
  await initPhysics();
  await progress(22, 'Насыпаем сугробы…');
  const view = new View($<HTMLCanvasElement>('view'));
  const { scene, camera, renderer } = view;
  const field = new SnowField();
  await progress(44, 'Сажаем ёлки…');
  const fieldMesh = new FieldMesh(field);
  scene.add(fieldMesh.group);
  const sky = new Sky(scene, renderer);
  const fx = new Fx(scene, field);
  const trees = new Trees(scene, field, fx);
  await progress(62, 'Топим печку…');
  await document.fonts?.load('800 44px Unbounded', 'СГУЩЁНКА').catch(() => {});
  const yard = new Yard(scene, field, fx, trees);
  field.syncAll();
  const bodies = new SnowBodies(scene, field, fx);
  const balls = new Projectiles(scene, field, bodies, fx);
  balls.canopy = trees.canopy;
  const decor = new DecorSystem(scene);
  const men = new Snowmen(field, bodies, decor, balls, fx);
  const player = new Player(field, fx);
  const input = new Input(renderer.domElement);
  const hands = new Hands(camera);
  const tools = new Tools(scene, camera, player, field, bodies, balls, fx, decor, men, yard, hands);
  const battle = new Battle(men, player, field, trees, fx);
  const snowfall = new Snowfall();
  scene.add(snowfall.points);
  const audio = new Audio();
  fx.sound = audio.play;
  const ui = new UI();
  await progress(82, 'Готовим варежки…');

  // Хозяин двора: стоит у костра и встречает на заставке
  const HOST = { x: -4.9, z: -3.4 };
  let host: SnowBody[] = [];
  const buildHost = () => {
    host = [];
    [0.39, 0.29, 0.21].forEach((R, i) => {
      const low = host[i - 1];
      const b = bodies.create(new THREE.Vector3(HOST.x, low ? low.curP.y + (low.R + R) * 0.86 : field.height(HOST.x, HOST.z) + R * 0.75, HOST.z), R);
      b.body.setRotation(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.5), true);
      b.curQ.copy(b.body.rotation() as THREE.Quaternion);
      b.prevQ.copy(b.curQ);
      if (low) bodies.link(low, b);
      host.push(b);
    });
    men.dress(host, 'hat', false);
  };
  buildHost();

  // ───────────────────────── состояние ─────────────────────────
  let mode: 'menu' | 'play' | 'over' = 'menu';
  let started = false;
  let weather: Weather = 'clear';
  let photoMode = false;
  let menuA = 0.4;
  const wind = new THREE.Vector3(), gust = { a: 0.7 };
  const S = { q: 'high' as Quality | 'auto', vol: 0.8, sens: 1, music: true };
  try { Object.assign(S, JSON.parse(localStorage.getItem('snegolep-opts') ?? '{}')); } catch { /* настройки по умолчанию */ }
  const save = () => { try { localStorage.setItem('snegolep-opts', JSON.stringify(S)); } catch { /* не страшно */ } };

  const setQuality = (q: Quality) => {
    view.setQuality(q);
    fx.density = q === 'low' ? 0.45 : q === 'mid' ? 0.75 : 1;
    sky.setShadowSize(q === 'low' ? 1024 : q === 'mid' ? 2048 : 4096);
    fieldMesh.lodScale = q === 'low' ? 0.55 : q === 'mid' ? 0.85 : 1.25;
    fieldMesh.material.defines!.SNOW_QUALITY = q === 'low' ? 0 : 1;
    fieldMesh.material.needsUpdate = true;
    seg('quality', q);
  };

  // ───────────────────────── события мира ─────────────────────────
  bodies.onRoll = (s, m) => audio.setRoll(s, m);
  bodies.onDecorDrop = (d, b, vel) => {
    const def = decorDef(d.id), p = new THREE.Vector3(), q = new THREE.Quaternion();
    decor.detach(b, d);
    if (d.id === 'scarf') return;
    d.obj.position.copy(d.dir).multiplyScalar(b.R);
    p.copy(d.obj.position).applyQuaternion(b.curQ).add(b.curP);
    q.copy(b.curQ).multiply(d.obj.quaternion);
    const s = d.obj.scale.x, o = def.build();
    o.scale.setScalar(s);
    if (s < 0.4) return; // брови не нужны
    yard.dynamic(o, def.col(o).setMass(def.mass), p, q, def.r, def.mass, 'item', 40, vel.clone().add(new THREE.Vector3(rand(-1, 1), rand(1, 2.6), rand(-1, 1))));
  };
  bodies.onShatter = (b, by) => {
    fx.sound?.('shatter', b.curP, clamp(0.4 + b.mass / 80, 0.4, 1.2));
    men.noteHit(by);
  };
  balls.playerHit = battle.playerHit;
  balls.onBody = (b, t) => {
    men.noteHit(b.byPlayer ? 1 : 2);
    const m = t.owner as { stun: number; team: number } | null;
    if (m) m.stun = Math.max(m.stun, 0.35);
    const r = battle.scored(b, t);
    if (r) ui.hitmark(r.head);
    else if (b.byPlayer) ui.hitmark(false);
  };
  balls.onProp = (b, kind) => { if (b.byPlayer && kind === 'metal') ui.hitmark(false); };
  yard.onCan = (n, total) => {
    if (n === total) {
      fx.sound?.('chime', null, 0.9);
      ui.toast('Все банки сбиты!');
      quest('cans');
    }
  };
  const pyramid = yard.cans[1].home!.p;
  yard.touched = () =>
    bodies.list.some((b) => b.curP.distanceTo(pyramid) < b.R + 0.75) || player.pos.distanceTo(pyramid) < 1.25 || fx.chunkNear(pyramid, 0.6);
  men.onDefeat = (s, by) => battle.defeated(s, by);
  tools.toast = (s) => ui.toast(s);
  const quest = (id: Parameters<UI['complete']>[0]) => {
    if (battle.phase !== 'off' || !ui.complete(id)) return;
    fx.sound?.('chime', null, 0.6, 1.2);
  };
  const checkStack = (st: SnowBody[]) => {
    if (st.length >= 2) quest('two');
    if (st.length >= 3) quest('three');
    const r = rate(st);
    if (r.ready) quest('face');
    return r;
  };
  tools.onEvent = (e, d) => {
    if (e === 'stack') {
      const r = checkStack(d as SnowBody[]), n = (d as SnowBody[]).length;
      if (n >= 2) ui.toast(`${n} ${plural(n, 'ком', 'кома', 'комьев')}, ${Math.round(r.mass)} кг, рост ${Math.round(r.height * 100)} см`);
    } else if (e === 'decor') checkStack(d as SnowBody[]);
    else if (e === 'alive') {
      const r = d as ReturnType<typeof rate>;
      if (!host.includes(tools.hit?.body as SnowBody)) for (const q of ['two', 'face', 'alive'] as const) quest(q);
      ui.banner('Ожил!', `Оценка ${r.score} из 100. ${r.score >= 88 ? 'Шедевр двора' : r.score >= 72 ? 'Красавец' : r.score >= 52 ? 'Добротный снеговик' : 'Кривоват, зато свой'}`, 3.6);
    }
  };
  const skipHint = () => (input.touch ? '' : '. Enter — начать сразу');
  battle.onChange = (w, d) => {
    if (w === 'prep') ui.banner(`Волна ${battle.wave}`, battle.wave === 1 ? 'Слепи снежки, насыпь лопатой стенку' + skipHint() : 'Передышка: погрейся у костра' + skipHint(), 4);
    else if (w === 'fight') ui.banner('В бой!', '', 1.3);
    else if (w === 'clear') ui.toast('Волна отбита!');
    else if (w === 'defeat') {
      const q = d as { name: string; pts: number; byPlayer: boolean };
      ui.toast(`${q.name} рассыпался: +${q.pts}`);
    } else if (w === 'hurt') {
      const q = d as { face: boolean; dmg: number; from: THREE.Vector3 };
      ui.faceSplat(q.face ? 1 : 0.25);
      ui.hurtFrom(player.yaw - Math.atan2(q.from.x, q.from.z));
    } else if (w === 'over') {
      mode = 'over';
      input.enabled = false;
      input.unlock();
      $('hud').hidden = $('touch').hidden = true;
      ui.gameOver(battle);
    }
  };

  // ───────────────────────── меню ─────────────────────────
  const seg = (id: string, on: string) => { for (const b of $(id).children) b.setAttribute('aria-pressed', String((b as HTMLElement).dataset.v === on)); };
  const fill = (id: string, items: [string, string][], cb: (v: string) => void) => {
    $(id).innerHTML = items.map(([v, n]) => `<button data-v="${v}">${n}</button>`).join('');
    $(id).onclick = (e) => { const v = (e.target as HTMLElement).dataset.v; if (v) cb(v); };
  };
  const setWeather = (w: Weather) => { weather = w; sky.targetCloud = WEATHER[w].cloud; seg('weather', w); };
  fill('weather', Object.entries(WEATHER).map(([k, v]) => [k, v.name]), (v) => setWeather(v as Weather));
  fill('quality', [['low', 'Быстро'], ['mid', 'Средне'], ['high', 'Красиво']], (v) => { S.q = v as Quality; setQuality(v as Quality); save(); });
  const range = (id: string, v: number, f: (v: number) => string, cb: (v: number) => void) => {
    const el = $<HTMLInputElement>(id), show = () => ($(id + '-o').textContent = f(Number(el.value)));
    el.value = String(v);
    el.oninput = () => { cb(Number(el.value)); show(); };
    show();
  };
  const hhmm = (v: number) => `${String(Math.floor(v)).padStart(2, '0')}:${String(Math.floor((v % 1) * 60)).padStart(2, '0')}`;
  const tempNote = () => ($('temp-n').textContent = bodies.temperature > -4 ? 'Снег липкий: комья растут быстро, снеговик крепкий.' : bodies.temperature > -11 ? 'Лепится неохотно, снежки рыхлее.' : 'Сухой порошок: комья почти не растут.');
  range('time', sky.time, hhmm, (v) => (sky.targetTime = v));
  range('temp', bodies.temperature, (v) => `${v < 0 ? '−' + -v : v} °C`, (v) => { bodies.temperature = v; tempNote(); });
  tempNote();
  range('vol', S.vol, (v) => Math.round(v * 100) + '%', (v) => { S.vol = v; audio.setVolume(v); save(); });
  range('sens', S.sens, (v) => v.toFixed(1).replace('.', ','), (v) => { S.sens = input.sens = v; save(); });
  audio.volume = S.vol;
  input.sens = S.sens;
  audio.musicOn = S.music;
  const mus = $<HTMLInputElement>('music');
  mus.checked = S.music;
  mus.onchange = () => { S.music = mus.checked; audio.setMusic(mus.checked); save(); };
  $<HTMLInputElement>('flow').onchange = (e) => (sky.speed = (e.target as HTMLInputElement).checked ? 0.02 : 0);
  $('fresh').onclick = () => {
    tools.reset();
    men.clear();
    bodies.clear();
    fx.clear();
    field.reset();
    trees.reset();
    for (const t of trees.list) field.carveStatic((x, z) => 0.25 + 0.75 * saturate((Math.hypot(x - t.x, z - t.z) - 0.12) / t.r), t.x - t.r, t.z - t.r, t.x + t.r, t.z + t.r);
    yard.resetCans();
    field.syncAll();
    buildHost();
    ui.toast('Двор снова нетронут');
  };
  for (const b of $('tools').children) (b as HTMLElement).onclick = () => tools.select((b as HTMLElement).dataset.t as Tool);
  const best = () => { if (battle.best) $('best').textContent = 'Рекорд: ' + battle.best; };
  best();

  const play = (fight: boolean | null) => {
    audio.start();
    audio.setMusic(S.music);
    $('menu').hidden = true;
    $('over').hidden = true;
    $('hud').hidden = false;
    $('touch').hidden = !input.touch;
    if (fight !== null) {
      tools.reset();
      if (!started || fight) player.spawn(fight ? 0.5 : 2.2, fight ? 3 : 8.5, fight ? 0 : 0.16);
      tools.select('throw');
      if (fight) battle.start();
      else battle.stop();
      started = true;
      if (!fight) ui.banner('Катай ком', input.touch ? 'Выбери внизу ком и держи «Действие», шагая вперёд' : 'Зачерпни снег левой кнопкой, потом нажми F', 5);
    }
    mode = 'play';
    input.enabled = true;
    input.clear();
    input.endFrame();
    input.lock();
    audio.battle = battle.phase !== 'off';
  };
  const pause = () => {
    if (mode !== 'play') return;
    mode = 'menu';
    input.enabled = false;
    input.clear();
    const f = battle.phase !== 'off';
    $('menu').hidden = false;
    $('hud').hidden = $('touch').hidden = true;
    $('resume').hidden = false;
    $('play').hidden = $('fight').hidden = f;
    $('play').querySelector('span')!.textContent = 'Начать прогулку заново';
    $('resume').classList.add('primary');
    $('play').classList.remove('primary');
    $('quit').hidden = !f;
    $('lead').textContent = f ? 'Бой на паузе.' : 'Двор ждёт. Всё слепленное стоит на месте.';
    $<HTMLInputElement>('time').value = String(sky.time);
    $('time-o').textContent = hhmm(sky.time);
    best();
  };
  const toMenu = () => {
    battle.stop();
    audio.battle = false;
    $('over').hidden = true;
    mode = 'play';
    pause();
  };
  $('play').onclick = () => play(false);
  $('fight').onclick = $('again').onclick = () => play(true);
  $('resume').onclick = () => play(null);
  $('quit').onclick = $('to-menu').onclick = toMenu;
  input.onLock = (l) => { if (!l && mode === 'play' && !photoMode && !input.touch) pause(); };
  setupTouch(input, renderer.domElement, pause);
  if (input.touch) ui.useTouch(input);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) player.bobScale = 0;

  // ───────────────────────── снимок ─────────────────────────
  let shot = false;
  const takePhoto = () => {
    shot = false;
    renderer.domElement.toBlob((b) => {
      if (!b) return;
      const f = $('photo'), u = URL.createObjectURL(b);
      f.querySelector('img')!.src = u;
      f.querySelector('a')!.href = u;
      // внутри чужой рамки скачивание запрещено: остаётся правый клик по снимку
      f.querySelector('a')!.hidden = window.self !== window.top;
      f.querySelector('span')!.textContent = `Двор, ${sky.clock}`;
      f.hidden = false;
      photoMode = true;
      input.unlock();
      f.querySelector('button')!.onclick = () => {
        f.hidden = true;
        photoMode = false;
        URL.revokeObjectURL(u);
        input.lock();
      };
    }, 'image/jpeg', 0.93);
  };

  // ───────────────────────── цикл ─────────────────────────
  const target: Target = { pos: new THREE.Vector3(), vel: new THREE.Vector3(), aimY: 0 };
  const canTarget = new THREE.Vector3();
  const playful = () => {
    const c = yard.cans.find((q) => !q.down) ?? yard.plates[0];
    return c && c.p1.distanceTo(player.pos) < 14 ? canTarget.copy(c.p1) : null;
  };

  const fixed = (active: boolean) => {
    player.step(input, STEP, active);
    tools.step(input, active);
    target.pos.copy(player.pos).setY(player.pos.y + 1.15 - player.crouch * 0.6);
    target.vel.copy(player.vel).setY(0);
    men.step(STEP, battle.phase === 'fight' && mode === 'play' ? target : null, player.pos, playful);
    bodies.preStep(STEP);
    fx.preStep();
    yard.preStep(STEP);
    world.step(events);
    bodies.postStep(STEP);
    fx.postStep(STEP);
    yard.postStep(STEP);
    balls.step(STEP);
    field.step(STEP);
    field.snowfall(WEATHER[weather].fall ** 2 * 0.0011, wind.length() * 0.25, STEP);
    yard.melt(STEP);
  };

  let headless = false; // проверки прокручивают физику без отрисовки
  let last = performance.now(), acc = 0, slow = 0, frames = 0, fpsT = 0;
  const sunC = new THREE.Color(), ambC = new THREE.Color();

  const frame = (now: number, manual?: number) => {
    const dt = manual ?? Math.min(0.1, (now - last) / 1000);
    last = now;
    const active = mode === 'play' && !photoMode && (input.ready || manual !== undefined);
    snowUniforms.uTime.value += dt;
    const t = snowUniforms.uTime.value;

    // ветер порывами
    const W = WEATHER[weather];
    gust.a += dt * 0.03 * Math.sin(t * 0.05);
    const g = W.wind * (0.65 + 0.35 * Math.sin(t * 0.31) + 0.25 * Math.sin(t * 0.93 + 2));
    wind.x = damp(wind.x, Math.cos(gust.a) * g, 0.7, dt);
    wind.z = damp(wind.z, Math.sin(gust.a) * g, 0.7, dt);
    fx.wind.copy(wind);

    if (active) {
      player.look(input);
      if (input.pressed('KeyT')) sky.targetTime = sky.night > 0.5 ? 9.2 : sky.time < 13 ? 15.7 : 21.5;
      if (input.pressed('Enter')) battle.skip();
      if (input.pressed('KeyP')) shot = true;
    }
    acc += dt;
    let n = 0;
    const run = mode !== 'menu' || battle.phase === 'off';
    if (run) while (acc >= STEP && n++ < 5) { fixed(active); acc -= STEP; }
    if (n > 5 || !run) acc = 0;
    const alpha = saturate(acc / STEP);

    if (mode === 'menu') {
      menuA += dt * 0.035;
      // до начала игры камера покачивается перед снеговиком, на паузе облетает игрока
      const c = started ? player.pos : new THREE.Vector3(HOST.x, field.ground(HOST.x, HOST.z), HOST.z);
      const r = started ? 6.5 : 4.3, a = started ? menuA : 0.52 + Math.sin(menuA * 2.4) * 0.13;
      camera.position.set(c.x + Math.sin(a) * r, 0, c.z + Math.cos(a) * r);
      camera.position.y = Math.max(field.height(camera.position.x, camera.position.z) + 0.9, c.y + (started ? 2.6 : 1.5));
      camera.lookAt(c.x - (started ? 0 : 0.35), c.y + (started ? 1.7 : 1.35), c.z);
      if (camera.fov !== 55) { camera.fov = 55; camera.updateProjectionMatrix(); }
      hands.root.visible = false;
    } else {
      player.applyCamera(camera, alpha, dt, t);
      hands.root.visible = !shot;
    }
    camera.updateMatrixWorld();

    if (mode === 'play') {
      tools.update(input, dt, active);
      if (active) battle.update(dt);
      if (tools.pushing && tools.pushing.R >= 0.4) quest('big');
    }
    hands.update(dt, { ballR: tools.ballR, stride: player.stride, speed: Math.hypot(player.vel.x, player.vel.z), lookX: input.lookX, lookY: input.lookY, charge: tools.charge, ready: true });

    sky.fog.density = damp(sky.fog.density, W.fog, 0.6, dt);
    sky.update(dt, mode === 'menu' ? new THREE.Vector3(camera.position.x * 0.4, 0, camera.position.z * 0.4) : player.pos);
    sky.dome.position.copy(camera.position);
    renderer.toneMappingExposure = sky.exposure;
    sunC.copy(sky.sun.color).multiplyScalar(sky.sun.intensity * 0.30);
    ambC.copy(sky.ambient);
    yard.smokeTint.value.copy(ambC).multiplyScalar(0.8);
    yard.px.value = view.px;

    bodies.render(alpha);
    balls.render(alpha);
    fx.update(dt, alpha, sunC, ambC, view.px);
    trees.update(dt, wind, W.fall);
    yard.update(dt, alpha, saturate(sky.night + (1 - saturate((sky.elevation - 1) / 9)) * 0.75), wind);
    decor.update(dt, wind);
    snowfall.update(dt, camera.position, W.fall, wind, ambC.clone().multiplyScalar(1.7).add(sunC.clone().multiplyScalar(0.5)), view.px);
    fieldMesh.update(camera);
    field.upload(renderer);
    audio.listener(camera.position, camera);
    audio.update(dt, wind.length(), W.fall, Math.hypot(player.pos.x - SPOTS.fire.x, player.pos.z - SPOTS.fire.z));

    if (!headless) view.render(dt);
    if (shot) takePhoto();
    ui.update(dt, tools, battle);
    $('grab').hidden = mode !== 'play' || input.ready || photoMode;
    if (mode === 'play' && input.soft && input.pressed('Escape')) pause();
    input.endFrame();

    // подстраиваем качество под видеокарту, пока игрок сам не выбрал
    frames++;
    fpsT += dt;
    if (fpsT > 1.5) {
      const fps = frames / fpsT;
      $('fps').textContent = `${Math.round(fps)} кадров в секунду`;
      if (manual === undefined && document.hasFocus() && fps < 38) slow++;
      else slow = 0;
      if (slow >= 3 && view.quality !== 'low' && localStorageAuto()) {
        setQuality(view.quality === 'high' ? 'mid' : 'low');
        slow = 0;
      }
      frames = fpsT = 0;
    }
  };
  const localStorageAuto = () => { try { return !JSON.parse(localStorage.getItem('snegolep-opts') ?? '{}').q; } catch { return true; } };

  setQuality(S.q === 'auto' ? 'high' : S.q);
  setWeather('clear');
  sky.update(0.016, player.pos);
  await progress(94, 'Протираем окна…');
  camera.position.set(6, 3, 6);
  frame(performance.now(), 0.016);
  await progress(100, 'Готово');
  $('menu').hidden = false;
  $('loading').classList.add('done');
  setTimeout(() => $('loading').remove(), 900);
  let stop = false;
  const loop = (n: number) => { if (!stop) frame(n); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);

  if (import.meta.env.DEV) {
    Object.assign(window, {
      snow: {
        THREE, field, bodies, fx, trees, yard, balls, men, player, tools, battle, sky, input, ui, view, audio, decor, world, play, pause, rate, setWeather, setQuality,
        /** Ручная прокрутка кадров для проверок. */
        run(n: number, dt = 1 / 60) { stop = true; for (let i = 0; i < n; i++) { headless = i < n - 1; frame(performance.now(), dt); } headless = false; },
        resume() { stop = false; last = performance.now(); },
        mode: () => mode,
      },
    });
    (await import('./devtest')).install((window as unknown as { snow: unknown }).snow);
  }
}

boot().catch((e) => {
  console.error(e);
  $('load-text').textContent = 'Не получилось запустить 3D-графику. Обнови браузер или включи аппаратное ускорение.';
});
export { lerp };
