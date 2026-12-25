import * as THREE from 'three';
import { clamp, rand, saturate } from './util';

/** Весь звук синтезируется на лету: ни одного аудиофайла. */
export class Audio {
  ctx: AudioContext | null = null;
  private master!: GainNode;
  private sfx!: GainNode;
  private music!: GainNode;
  private rev!: ConvolverNode;
  private noise!: AudioBuffer;
  private wind!: { f: BiquadFilterNode; g: GainNode; f2: BiquadFilterNode; g2: GainNode };
  private roll!: { g: GainNode; f: BiquadFilterNode };
  private ear = new THREE.Vector3();
  private right = new THREE.Vector3(1, 0, 0);
  private rollT = 0;
  private next = 0;
  private beat = 0;
  battle = false;
  volume = 0.8;
  musicOn = true;
  private last = new Map<string, number>();

  start() {
    if (this.ctx) return void this.ctx.resume();
    const C = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!C) return;
    const c = (this.ctx = new C());
    this.master = c.createGain();
    this.master.gain.value = this.volume;
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.ratio.value = 5;
    this.master.connect(comp).connect(c.destination);
    this.sfx = c.createGain();
    this.sfx.connect(this.master);
    this.music = c.createGain();
    this.music.gain.value = 0.16;
    this.music.connect(this.master);

    const n = (this.noise = c.createBuffer(1, c.sampleRate * 2, c.sampleRate)), d = n.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;

    // глухое зимнее эхо: снег съедает высокие
    const ir = c.createBuffer(2, c.sampleRate * 2.4, c.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const q = ir.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < q.length; i++) {
        const t = i / q.length;
        lp += (Math.random() * 2 - 1 - lp) * (0.45 - 0.38 * t);
        q[i] = lp * Math.pow(1 - t, 3.2);
      }
    }
    this.rev = c.createConvolver();
    this.rev.buffer = ir;
    const rg = c.createGain();
    rg.gain.value = 0.5;
    this.rev.connect(rg).connect(this.master);

    const loop = (type: BiquadFilterType, freq: number, q: number) => {
      const s = c.createBufferSource(), f = c.createBiquadFilter(), g = c.createGain();
      s.buffer = this.noise;
      s.loop = true;
      f.type = type;
      f.frequency.value = freq;
      f.Q.value = q;
      g.gain.value = 0;
      s.connect(f).connect(g).connect(this.sfx);
      s.start(0, Math.random());
      return { f, g };
    };
    const a = loop('bandpass', 320, 0.7), b = loop('bandpass', 1100, 5);
    this.wind = { f: a.f, g: a.g, f2: b.f, g2: b.g };
    this.roll = loop('bandpass', 900, 0.6);
    this.next = c.currentTime + 0.6;
  }

  setVolume(v: number) {
    this.volume = v;
    if (this.ctx) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
  }
  setMusic(on: boolean) {
    this.musicOn = on;
    if (this.ctx) this.music.gain.setTargetAtTime(on ? 0.16 : 0, this.ctx.currentTime, 0.2);
  }

  listener(p: THREE.Vector3, cam: THREE.Camera) {
    this.ear.copy(p);
    this.right.set(1, 0, 0).applyQuaternion(cam.quaternion);
  }

  private bus(at: THREE.Vector3 | null, gain: number) {
    const c = this.ctx!, g = c.createGain(), p = c.createStereoPanner();
    let k = gain;
    if (at) {
      const d = at.distanceTo(this.ear);
      k *= 1 / (1 + (d / 5) ** 1.5);
      p.pan.value = d > 0.4 ? clamp(at.clone().sub(this.ear).normalize().dot(this.right) * 0.8, -0.9, 0.9) : 0;
    }
    g.gain.value = k;
    g.connect(p).connect(this.sfx);
    const s = c.createGain();
    s.gain.value = at ? 0.35 : 0.1;
    p.connect(s).connect(this.rev);
    return k < 0.004 ? null : g;
  }
  private burst(o: AudioNode, t: number, dur: number, f: number, q: number, g: number, type: BiquadFilterType = 'bandpass', f1 = f) {
    const c = this.ctx!, s = c.createBufferSource(), b = c.createBiquadFilter(), e = c.createGain();
    s.buffer = this.noise;
    b.type = type;
    b.frequency.setValueAtTime(f, t);
    if (f1 !== f) b.frequency.exponentialRampToValueAtTime(f1, t + dur);
    b.Q.value = q;
    e.gain.setValueAtTime(0, t);
    e.gain.linearRampToValueAtTime(g, t + Math.min(0.006, dur * 0.2));
    e.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    s.connect(b).connect(e).connect(o);
    s.start(t, Math.random() * 1.6);
    s.stop(t + dur + 0.02);
  }
  private tone(o: AudioNode, t: number, dur: number, f: number, g: number, f1 = f, type: OscillatorType = 'sine') {
    const c = this.ctx!, s = c.createOscillator(), e = c.createGain();
    s.type = type;
    s.frequency.setValueAtTime(f, t);
    if (f1 !== f) s.frequency.exponentialRampToValueAtTime(f1, t + dur);
    e.gain.setValueAtTime(0, t);
    e.gain.linearRampToValueAtTime(g, t + 0.004);
    e.gain.exponentialRampToValueAtTime(0.0006, t + dur);
    s.connect(e).connect(o);
    s.start(t);
    s.stop(t + dur + 0.02);
  }
  /** Хруст: россыпь коротких щелчков шума разной высоты. */
  private crunch(o: AudioNode, t: number, dur: number, n: number, lo: number, hi: number, g: number, q = 1.4) {
    for (let i = 0; i < n; i++) this.burst(o, t + (i / n) * dur + rand(0.008), rand(0.014, 0.04), rand(lo, hi), q, g * rand(0.35, 1) * (1 - (i / n) * 0.45));
  }

  play = (name: string, at: THREE.Vector3 | null = null, gain = 1, pitch = 1) => {
    const c = this.ctx;
    if (!c || c.state !== 'running') return;
    const t = c.currentTime;
    // не больше одного одинакового звука раз в 25 мс
    if (t - (this.last.get(name) ?? -1) < 0.025) return;
    this.last.set(name, t);
    const o = this.bus(at, gain);
    if (!o) return;
    switch (name) {
      case 'step':
        this.crunch(o, t, 0.13, 8, 700, 3600, 0.5);
        this.crunch(o, t + 0.10, 0.09, 4, 1400, 4600, 0.26, 2.2);
        this.burst(o, t, 0.11, 210, 0.8, 0.5, 'lowpass');
        break;
      case 'squeak': this.crunch(o, t, 0.10, 7, 1200 * pitch, 2500 * pitch, 0.32, 7); this.burst(o, t, 0.09, 420, 0.8, 0.16); break;
      case 'scoop': this.crunch(o, t, 0.20, 9, 500, 2400, 0.36); this.burst(o, t, 0.2, 700, 0.6, 0.2, 'bandpass', 1500); break;
      case 'whoosh': this.burst(o, t, 0.26, 420 * pitch, 1.1, 0.6, 'bandpass', 1500 * pitch); break;
      case 'poof':
        this.burst(o, t, 0.22, 620, 0.6, 0.85, 'lowpass', 160);
        this.crunch(o, t + 0.02, 0.12, 6, 900, 3000, 0.22);
        break;
      case 'splat':
        this.burst(o, t, 0.12, 1500 * pitch, 0.7, 0.9, 'bandpass', 480);
        this.tone(o, t, 0.12, 165 * pitch, 0.5, 70);
        this.crunch(o, t + 0.015, 0.15, 7, 1200, 4200, 0.3);
        break;
      case 'thud': this.tone(o, t, 0.28, 96, 0.9, 38); this.burst(o, t, 0.2, 340, 0.6, 0.7, 'lowpass', 90); this.crunch(o, t, 0.16, 7, 500, 2200, 0.3); break;
      case 'knock': for (const [f, g, d] of [[190, 0.6, 0.13], [312, 0.35, 0.1], [540, 0.18, 0.06]]) this.tone(o, t, d, f * rand(0.96, 1.04), g, f * 0.9, 'triangle'); this.burst(o, t, 0.04, 1500, 0.8, 0.4); break;
      case 'clang': for (const [f, g, d] of [[806, 0.3, 0.7], [1372, 0.2, 0.55], [2214, 0.14, 0.4], [3391, 0.07, 0.25]]) this.tone(o, t, d, f * rand(0.98, 1.02) * pitch, g); this.burst(o, t, 0.03, 4200, 1, 0.3); break;
      case 'glass': this.tone(o, t, 0.4, 2600, 0.2); this.crunch(o, t, 0.2, 8, 3000, 7000, 0.25, 4); break;
      case 'ice': this.tone(o, t, 0.16, 2300 * rand(0.8, 1.2), 0.22, 480); this.tone(o, t, 0.07, 3100, 0.12, 2700); this.burst(o, t, 0.05, 3200, 1.5, 0.3); break;
      case 'slide': this.burst(o, t, 0.95, 1300 * pitch, 0.5, 0.55, 'bandpass', 260); this.crunch(o, t + 0.12, 0.7, 14, 500, 2600, 0.2); this.tone(o, t + 0.4, 0.4, 74, 0.35, 40); break;
      case 'branch': this.crunch(o, t, 0.24, 12, 2000, 6500, 0.26, 2); break;
      case 'jump': this.burst(o, t, 0.12, 500, 0.8, 0.35, 'bandpass', 900); break;
      case 'shatter': this.burst(o, t, 0.5, 900, 0.5, 1, 'lowpass', 130); this.tone(o, t, 0.35, 120, 0.9, 34); this.crunch(o, t, 0.6, 24, 500, 3600, 0.42); break;
      case 'hurt': this.burst(o, t, 0.3, 900, 0.7, 1, 'lowpass', 200); this.tone(o, t, 0.2, 130, 0.8, 55); this.crunch(o, t + 0.03, 0.25, 9, 800, 2500, 0.3); break;
      case 'place': this.tone(o, t, 0.2, 110, 0.6, 58); this.crunch(o, t, 0.2, 10, 700, 2600, 0.36); break;
      case 'pop': this.tone(o, t, 0.09, 460 * pitch, 0.3, 880 * pitch); this.crunch(o, t, 0.05, 3, 1500, 3000, 0.2); break;
      case 'chime': [0, 4, 7, 12].forEach((s, i) => this.bell(t + i * 0.09, 784 * pitch * 2 ** (s / 12), 0.35, o)); break;
      case 'wave': [0, 5, 7, 12, 7, 12].forEach((s, i) => this.bell(t + i * 0.12, 587 * 2 ** (s / 12), 0.4, o)); break;
      case 'lose': [7, 3, 0, -5].forEach((s, i) => this.bell(t + i * 0.24, 392 * 2 ** (s / 12), 0.4, o)); break;
      case 'tick': this.tone(o, t, 0.035, 1900 * pitch, 0.1); break;
      case 'laugh': for (let i = 0; i < 4; i++) this.tone(o, t + i * 0.12, 0.1, (300 - i * 22) * pitch, 0.35, (230 - i * 20) * pitch, 'triangle'); break;
    }
  };

  private bell(t: number, f: number, g: number, o: AudioNode) {
    this.tone(o, t, 1.7, f, g);
    this.tone(o, t, 0.7, f * 2.01, g * 0.28);
    this.tone(o, t, 0.25, f * 4.07, g * 0.16);
  }

  setRoll(speed: number, mass: number) {
    this.rollT = Math.max(this.rollT, saturate(speed / 2.4) * clamp(0.4 + mass / 160, 0.4, 1.2));
  }

  update(dt: number, windSpeed: number, storm: number, fireDist: number) {
    const c = this.ctx;
    if (!c || c.state !== 'running') return;
    const t = c.currentTime;
    const gust = 0.6 + 0.4 * Math.sin(t * 0.37) * Math.sin(t * 0.83 + 1);
    this.wind.g.gain.setTargetAtTime((0.018 + windSpeed * 0.02 + storm * 0.05) * gust, t, 0.4);
    this.wind.f.frequency.setTargetAtTime(230 + windSpeed * 42 * gust, t, 0.5);
    this.wind.g2.gain.setTargetAtTime(Math.max(0, windSpeed - 2.5) * 0.0055 * gust, t, 0.4);
    this.wind.f2.frequency.setTargetAtTime(700 + windSpeed * 90 * gust, t, 0.7);
    this.roll.g.gain.setTargetAtTime(this.rollT * 0.32 * rand(0.7, 1.2), t, 0.04);
    this.roll.f.frequency.setTargetAtTime(520 + this.rollT * 900 * rand(0.7, 1.3), t, 0.03);
    this.rollT = Math.max(0, this.rollT - dt * 5);
    if (fireDist < 9 && Math.random() < dt * 9) {
      const o = this.bus(null, saturate(1 - fireDist / 9) * 0.4);
      if (o) this.burst(o, t, rand(0.008, 0.03), rand(1200, 5200), 2, rand(0.3, 1));
    }
    this.compose(t);
  }

  /** Музыкальная шкатулка: свободные арпеджио по кругу аккордов. */
  private compose(t: number) {
    if (!this.musicOn) { this.next = Math.max(this.next, t); return; }
    const c = this.ctx!;
    const step = this.battle ? 0.19 : 0.36;
    if (this.next < t - 1) this.next = t + 0.1;
    while (this.next < t + 0.25) {
      const b = this.beat++, bar = Math.floor(b / 16) % 8;
      const calm = [[0, 4, 7, 11], [-3, 0, 4, 7], [5, 9, 12, 16], [7, 11, 14, 17], [0, 4, 7, 14], [4, 7, 11, 14], [5, 9, 12, 14], [7, 9, 14, 16]];
      const tense = [[-3, 0, 4, 7], [-3, 0, 4, 9], [5, 9, 12, 16], [4, 8, 11, 14], [-3, 0, 4, 7], [0, 4, 7, 12], [2, 5, 9, 12], [4, 8, 11, 16]];
      const ch = (this.battle ? tense : calm)[bar], q = b % 16;
      const o = c.createGain();
      o.gain.value = 1;
      o.connect(this.music);
      const s = c.createGain();
      s.gain.value = 0.7;
      o.connect(s).connect(this.rev);
      const root = 523.25;
      const play = [0, 3, 6, 8, 11, 14].includes(q) || Math.random() < (this.battle ? 0.5 : 0.16);
      if (play) {
        const n = ch[(q * 3 + bar + (Math.random() < 0.3 ? 1 : 0)) % 4] + (q > 7 ? 12 : 0);
        this.bell(this.next + rand(0.012), root * 2 ** (n / 12), 0.34 + (q === 0 ? 0.12 : 0), o);
      }
      if (q === 0 || (this.battle && q % 4 === 0)) {
        this.tone(o, this.next, this.battle ? 0.3 : 3.6, (root / 4) * 2 ** (ch[0] / 12), 0.5);
        if (q === 0) this.tone(o, this.next, 4, (root / 2) * 2 ** (ch[2] / 12), 0.2);
      }
      // бубенцы в бою
      if (this.battle && q % 2 === 0) this.burst(o, this.next, 0.05, 7200, 3, q % 4 === 0 ? 0.32 : 0.16);
      this.next += step;
    }
  }
}
