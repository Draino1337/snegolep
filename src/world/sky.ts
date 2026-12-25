import * as THREE from 'three';
import { snowUniforms } from '../snow/material';
import { clamp, damp, lerp, saturate, smoothstep } from '../core/util';

type RGB = [number, number, number];
interface Key {
  e: number; // высота солнца, градусы
  zen: RGB;
  hor: RGB;
  sun: RGB;
  sunI: number;
  env: number;
  exp: number;
}
const hex = (h: number): RGB => {
  const c = new THREE.Color(h);
  return [c.r, c.g, c.b];
};
const KEYS: Key[] = [
  { e: -18, zen: hex(0x060d24), hor: hex(0x16294a), sun: hex(0x9db8ff), sunI: 0.75, env: 1.0, exp: 1.75 },
  { e: -9, zen: hex(0x0d1b48), hor: hex(0x3b4a80), sun: hex(0xa8bdff), sunI: 0.6, env: 0.95, exp: 1.5 },
  { e: -3, zen: hex(0x22397f), hor: hex(0xb98aa6), sun: hex(0xff9d7a), sunI: 0.35, env: 0.9, exp: 1.25 },
  { e: 2, zen: hex(0x3a62ab), hor: hex(0xf6b08a), sun: hex(0xff9a5c), sunI: 2.5, env: 0.85, exp: 1.08 },
  { e: 9, zen: hex(0x3c79c6), hor: hex(0xf4dcc0), sun: hex(0xffc58c), sunI: 3.9, env: 0.85, exp: 0.95 },
  { e: 24, zen: hex(0x2d74c9), hor: hex(0xcfe6f7), sun: hex(0xfff0dc), sunI: 4.3, env: 0.9, exp: 0.85 },
  { e: 40, zen: hex(0x2a6fc6), hor: hex(0xc4e2f8), sun: hex(0xfff6ea), sunI: 4.4, env: 0.9, exp: 0.82 },
];

const FRAG = /* glsl */ `
varying vec3 vDir;
uniform vec3 uZen, uHor, uSun, uSunDir, uMoonDir, uGround;
uniform float uTime, uNight, uCloud, uDay;
uniform sampler2D uNoise;
float hash(vec3 p){ p = fract(p * .3183099 + .1); p *= 17.; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float n2(vec2 p){ return texture2D(uNoise, p).b; }
void main(){
  vec3 d = normalize(vDir);
  float up = max(d.y, 0.);
  float sd = max(dot(d, uSunDir), 0.);
  vec3 col = mix(uHor, uZen, pow(smoothstep(0., .62, up), .55));
  // зарево у солнца
  float low = exp(-up * 7.);
  col += uSun * (pow(sd, 7.) * .30 * low + pow(sd, 60.) * .5 + pow(sd, 900.) * 3.) * uDay * (1. - uCloud * .75);
  col += uSun * smoothstep(.99965, .9998, sd) * 90. * uDay * (1. - uCloud);
  // звёзды
  if (uNight > .01 && d.y > 0.) {
    vec3 q = d * 190.; vec3 id = floor(q); float h = hash(id);
    float s = step(.9935, h) * smoothstep(.45, .0, length(fract(q) - .5));
    float tw = .6 + .4 * sin(uTime * (1. + h * 40.) + h * 900.);
    col += vec3(.8,.9,1.) * s * tw * uNight * 2.4 * smoothstep(0., .25, d.y) * (1. - uCloud);
    // млечный путь
    float mw = exp(-pow(dot(d, normalize(vec3(.5,.35,-.75))) * 3.2, 2.));
    col += vec3(.10,.12,.2) * mw * n2(d.xz * .6 + d.y) * uNight * .55 * (1. - uCloud);
    // полярное сияние
    float a = 0.; vec3 ac = vec3(0.);
    if (d.y > .04) {
      for (int i = 0; i < 14; i++) {
        float t = float(i) / 14.;
        vec2 p = d.xz / (d.y + .18) * (1. + t * .32);
        vec2 w = p * .055 + vec2(uTime * .0011, -uTime * .0007);
        float n = n2(w + n2(p * .017 + uTime * .0006) * .22);
        float r = 1. - abs(n - .5) * 2.;
        r = pow(saturate(r), 13.) * (.55 + .45 * n2(vec2(p.x * .5 + uTime * .006, p.y * .06)));
        vec3 c = mix(vec3(.08, .95, .45), vec3(.42, .18, .95), smoothstep(.15, 1., t));
        ac += c * r * exp(-t * 2.2);
      }
      ac *= .20 * smoothstep(.04, .28, d.y) * smoothstep(1.05, .4, d.y) * (.35 + .65 * smoothstep(-.7, .5, -d.z));
      col += ac * uNight * (1. - uCloud);
    }
    // луна
    float md = dot(d, uMoonDir);
    float disc = smoothstep(.99945, .99965, md);
    col = mix(col, vec3(1., .97, .9) * (1.5 + .6 * (n2(d.xy * 14.) - .5)), disc * uNight * (1. - uCloud));
    col += vec3(.55,.66,.95) * (pow(max(md, 0.), 700.) * .5 + pow(max(md, 0.), 24.) * .10) * uNight * (1. - uCloud);
  }
  // облака
  if (d.y > .015) {
    vec2 p = d.xz / (d.y + .13) * .045 + uTime * .00035;
    float c = n2(p) * .55 + n2(p * 2.7 + .3) * .28 + n2(p * 7.1) * .17;
    float cov = smoothstep(.60 - uCloud * .42, .78 - uCloud * .2, c) * smoothstep(.015, .16, d.y);
    vec3 lit = mix(uHor * .92, uSun * .55 + uHor * .4, uDay * (.25 + .75 * pow(sd, 2.)));
    lit = mix(lit, uHor * .72, uCloud * .8);
    col = mix(col, lit, cov * mix(.62, .97, uCloud));
  }
  col = mix(col, uHor * .82, uCloud * .7 * (1. - smoothstep(.0, .9, up) * .4));
  // ниже горизонта — отражённый от снега свет (важно для карты окружения)
  if (d.y < 0.) col = mix(uHor, uGround, smoothstep(0., -.18, d.y));
  gl_FragColor = vec4(max(col, 0.), 1.);
}`;

export class Sky {
  time = 14.3;
  targetTime = 14.3;
  speed = 0; // часов в секунду
  cloud = 0;
  targetCloud = 0;
  sunDir = new THREE.Vector3();
  exposure = 1;
  /** Рассеянный свет неба для частиц без карты окружения. */
  ambient = new THREE.Color();
  night = 0;
  sun = new THREE.DirectionalLight(0xffffff, 3);
  fog = new THREE.FogExp2(0xffffff, 0.003);
  dome: THREE.Mesh;
  private mat: THREE.ShaderMaterial;
  private pmrem: THREE.PMREMGenerator;
  private envScene = new THREE.Scene();
  private envRT: THREE.WebGLRenderTarget | null = null;
  private lastEnv = { t: -99, c: -99 };
  private elev = 0;

  constructor(private scene: THREE.Scene, renderer: THREE.WebGLRenderer) {
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uZen: { value: new THREE.Color() }, uHor: { value: new THREE.Color() }, uSun: { value: new THREE.Color() },
        uGround: { value: new THREE.Color() }, uSunDir: { value: new THREE.Vector3() }, uMoonDir: { value: new THREE.Vector3() },
        uTime: snowUniforms.uTime, uNight: { value: 0 }, uCloud: { value: 0 }, uDay: { value: 1 }, uNoise: snowUniforms.uNoise,
      },
      vertexShader: `varying vec3 vDir; void main(){ vDir = position; vec4 p = projectionMatrix * vec4(mat3(modelViewMatrix) * position, 1.); gl_Position = p.xyww; }`,
      fragmentShader: `#include <common>\n${FRAG}`,
      side: THREE.BackSide, depthWrite: false, fog: false, toneMapped: false,
    });
    const geo = new THREE.IcosahedronGeometry(10, 5);
    this.dome = new THREE.Mesh(geo, this.mat);
    this.dome.frustumCulled = false;
    this.dome.renderOrder = -10;
    scene.add(this.dome);
    this.envScene.add(new THREE.Mesh(geo, this.mat));
    this.pmrem = new THREE.PMREMGenerator(renderer);

    const s = this.sun;
    s.castShadow = true;
    s.shadow.mapSize.set(4096, 4096);
    const c = s.shadow.camera;
    c.left = c.bottom = -30;
    c.right = c.top = 30;
    c.near = 1;
    c.far = 160;
    s.shadow.bias = -0.0004;
    s.shadow.normalBias = 0.03;
    s.shadow.radius = 2.2;
    scene.add(s, s.target);
    scene.fog = this.fog;
  }

  setShadowSize(n: number) {
    this.sun.shadow.mapSize.set(n, n);
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null;
  }

  update(dt: number, focus: THREE.Vector3) {
    if (this.speed) this.targetTime = (this.targetTime + this.speed * dt) % 24;
    let dT = ((this.targetTime - this.time + 36) % 24) - 12;
    if (Math.abs(dT) > 0.001) this.time = (this.time + dT * (1 - Math.exp(-1.6 * dt)) + 24) % 24;
    this.cloud = damp(this.cloud, this.targetCloud, 0.6, dt);

    const elev = -12 + 38 * Math.cos(((this.time - 12) / 24) * Math.PI * 2);
    this.elev = elev;
    const az = ((this.time - 12) / 24) * Math.PI * 2 + 1.1;
    const er = THREE.MathUtils.degToRad(elev);
    const u = this.mat.uniforms;
    (u.uSunDir.value as THREE.Vector3).set(Math.sin(az) * Math.cos(er), Math.sin(er), Math.cos(az) * Math.cos(er));
    const moon = (u.uMoonDir.value as THREE.Vector3).set(-0.42, 0.52, -0.74).normalize();

    let i = 0;
    while (i < KEYS.length - 2 && KEYS[i + 1].e < elev) i++;
    const a = KEYS[i], b = KEYS[i + 1], t = saturate((elev - a.e) / (b.e - a.e));
    const mix = (x: RGB, y: RGB, c: THREE.Color) => c.setRGB(lerp(x[0], y[0], t), lerp(x[1], y[1], t), lerp(x[2], y[2], t));
    const zen = mix(a.zen, b.zen, u.uZen.value), hor = mix(a.hor, b.hor, u.uHor.value), sun = mix(a.sun, b.sun, u.uSun.value);
    const cl = this.cloud;
    const lum = hor.r * 0.3 + hor.g * 0.5 + hor.b * 0.2;
    const grey = new THREE.Color(lum * 0.86, lum * 0.93, lum * 1.03);
    zen.lerp(grey, cl * 0.8);
    hor.lerp(grey, cl * 0.75);

    this.night = smoothstep(-3, -11, elev);
    const day = smoothstep(-4, 1, elev);
    u.uNight.value = this.night;
    u.uDay.value = day;
    u.uCloud.value = cl;

    // ночью светит луна; в сумерках источники плавно сменяются
    const useMoon = elev < -5;
    this.sunDir.copy(useMoon ? moon : (u.uSunDir.value as THREE.Vector3));
    if (!useMoon) this.sunDir.y = Math.max(this.sunDir.y, 0.045), this.sunDir.normalize();
    const fade = useMoon ? smoothstep(-5, -9, elev) : smoothstep(-4.5, 1.5, elev);
    this.sun.color.copy(sun);
    this.sun.intensity = lerp(a.sunI, b.sunI, t) * fade * (1 - cl * 0.86);
    snowUniforms.uSunW.value.copy(this.sunDir);
    snowUniforms.uSparkle.value = (1 - cl * 0.9) * (useMoon ? 1.6 : 1);

    // тень привязана к сетке текселей, чтобы не дрожала
    const size = 60 / this.sun.shadow.mapSize.x;
    const f = this.sun.target.position;
    f.set(Math.round(focus.x / size / 8) * size * 8, 0, Math.round(focus.z / size / 8) * size * 8);
    this.sun.position.copy(f).addScaledVector(this.sunDir, 80);

    const g = u.uGround.value as THREE.Color;
    g.copy(hor).lerp(zen, 0.35).multiplyScalar(0.62);
    g.r += sun.r * this.sun.intensity * 0.035;
    g.g += sun.g * this.sun.intensity * 0.035;
    g.b += sun.b * this.sun.intensity * 0.035;

    this.fog.color.copy(hor).lerp(zen, 0.12).multiplyScalar(lerp(1, 0.88, cl));
    this.ambient.copy(zen).lerp(hor, 0.45).multiplyScalar(0.95);
    this.exposure = lerp(a.exp, b.exp, t) * lerp(1, 1.12, cl) * 1.42;
    this.scene.environmentIntensity = lerp(a.env, b.env, t) * 1.05;

    if (Math.abs(this.time - this.lastEnv.t) > 0.12 || Math.abs(cl - this.lastEnv.c) > 0.05) this.updateEnv();
  }

  private updateEnv() {
    this.lastEnv = { t: this.time, c: this.cloud };
    // солнечный диск даёт прямой свет, в карту окружения его не берём
    const d = this.mat.uniforms.uDay.value, n = this.mat.uniforms.uNight.value;
    this.mat.uniforms.uDay.value = d * 0.25;
    const old = this.envRT;
    this.envRT = this.pmrem.fromScene(this.envScene, 0.03, 0.1, 50);
    this.scene.environment = this.envRT.texture;
    old?.dispose();
    this.mat.uniforms.uDay.value = d;
    this.mat.uniforms.uNight.value = n;
  }

  get clock() {
    const h = Math.floor(this.time), m = Math.floor((this.time - h) * 60);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  get elevation() {
    return clamp(this.elev, -50, 50);
  }
}
