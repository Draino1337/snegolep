import * as THREE from 'three';
import { mulberry } from '../core/util';
import { CELL, HALF, N } from './field';

/** Бесшовная текстура: RG — градиент шума, B — сам шум, A — белый шум. */
function makeNoiseTexture() {
  const S = 256, rnd = mulberry(77);
  const val = new Float32Array(S * S);
  let amp = 1;
  for (let cells = 8; cells <= 128; cells *= 2) {
    const g = new Float32Array(cells * cells).map(() => rnd() * 2 - 1);
    for (let y = 0; y < S; y++)
      for (let x = 0; x < S; x++) {
        const fx = (x / S) * cells, fy = (y / S) * cells;
        const i = fx | 0, j = fy | 0;
        let u = fx - i, v = fy - j;
        u = u * u * (3 - 2 * u);
        v = v * v * (3 - 2 * v);
        const i1 = (i + 1) % cells, j1 = (j + 1) % cells;
        const a = g[j * cells + i] * (1 - u) + g[j * cells + i1] * u;
        const b = g[j1 * cells + i] * (1 - u) + g[j1 * cells + i1] * u;
        val[y * S + x] += amp * (a * (1 - v) + b * v);
      }
    amp *= 0.55;
  }
  const d = new Uint8Array(S * S * 4);
  const at = (x: number, y: number) => val[((y + S) % S) * S + ((x + S) % S)];
  for (let y = 0; y < S; y++)
    for (let x = 0; x < S; x++) {
      const p = (y * S + x) * 4;
      d[p] = 128 + Math.max(-127, Math.min(127, (at(x - 1, y) - at(x + 1, y)) * 210));
      d[p + 1] = 128 + Math.max(-127, Math.min(127, (at(x, y - 1) - at(x, y + 1)) * 210));
      d[p + 2] = 128 + Math.max(-127, Math.min(127, at(x, y) * 70));
      d[p + 3] = rnd() * 255;
    }
  const t = new THREE.DataTexture(d, S, S, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  t.needsUpdate = true;
  return t;
}

/** Общие для всех снежных материалов параметры. */
export const snowUniforms = {
  uNoise: { value: makeNoiseTexture() },
  uField: { value: null as THREE.Texture | null },
  uSunW: { value: new THREE.Vector3(0.5, 0.4, 0.3) },
  uSparkle: { value: 1 },
  uTime: { value: 0 },
  uSss: { value: new THREE.Color(0.42, 0.62, 0.95) },
  uDetail: { value: 1 },
};

type Mode = 'field' | 'object' | 'world';

const PARS = /* glsl */ `
uniform sampler2D uNoise;
uniform vec3 uSunW, uSss;
uniform float uSparkle, uDetail;
varying vec3 vWPos;
varying vec3 vOPos;
#ifdef SNOW_FIELD
uniform highp sampler2D uField;
#endif
float gPack = 0.0, gShadow = 1.0, gAo = 1.0, gIce = 0.0, gSnow = 1.0;

vec3 hash33(vec3 p){
  p = fract(p * vec3(.1031,.1030,.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
// блёстки: в каждой ячейке свой кристалл со случайной гранью
float glints(vec3 P, vec3 n, vec3 h, float dist){
  float lvl = log2(max(dist, .45)), l0 = floor(lvl), f = lvl - l0, acc = 0.;
  for (int k = 0; k < 2; k++) {
    vec3 q = P * (210. / exp2(l0 + float(k)));
    vec3 id = floor(q), r = hash33(id);
    vec3 nr = normalize(n + (hash33(id + 19.7) - .5) * 1.9);
    float d = length(fract(q) - .5 - (r - .5) * .45);
    float s = pow(saturate(dot(nr, h)), 420.) * smoothstep(.42, .12, d);
    acc += s * (k == 0 ? 1. - f : f);
  }
  return acc;
}
vec3 triNoise(vec3 p, vec3 n){
  vec3 w = abs(n); w = w * w; w /= w.x + w.y + w.z;
  vec2 a = texture2D(uNoise, p.yz).xy - .5, b = texture2D(uNoise, p.xz).xy - .5, c = texture2D(uNoise, p.xy).xy - .5;
  return vec3(0., a.x, a.y) * w.x + vec3(b.x, 0., b.y) * w.y + vec3(c.x, c.y, 0.) * w.z;
}
`;

const FIELD_NORMAL = /* glsl */ `
  vec2 fuv = (vWPos.xz + ${HALF.toFixed(1)}) / ${(N * CELL).toFixed(1)} + ${(0.5 / N).toFixed(8)};
  vec4 fc = texture2D(uField, fuv);
  float camD = length(vViewPosition);
  float fe = max(1., max(fwidth(fuv.x), fwidth(fuv.y)) * ${N}. * .7);
  float te = fe / ${N}.;
  float hL = texture2D(uField, fuv - vec2(te, 0.)).r, hR = texture2D(uField, fuv + vec2(te, 0.)).r;
  float hD = texture2D(uField, fuv - vec2(0., te)).r, hU = texture2D(uField, fuv + vec2(0., te)).r;
  vec3 nW = normalize(vec3(hL - hR, 2. * fe * ${CELL}, hD - hU));
  gPack = fc.g;
  gSnow = smoothstep(.012, .06, fc.b + (texture2D(uNoise, vWPos.xz * 1.7).b - .5) * .05);
  gIce = fc.a;
  float vN = texture2D(uNoise, vWPos.xz * .021).b;
  float nearK = 1. - smoothstep(14., 46., camD);
  // рябь наста, комочки и зерно
  vec2 g1 = texture2D(uNoise, vWPos.xz * vec2(.16, .11)).xy - .5;
  vec2 g2 = texture2D(uNoise, vWPos.xz * .83 + 7.).xy - .5;
  vec2 g3 = texture2D(uNoise, vWPos.xz * 3.1 + 3.).xy - .5;
  vec2 mg = g1 * .20 + (g2 * mix(.26, .34, gPack) + g3 * mix(.30, .16, gPack)) * nearK;
  nW = normalize(nW + vec3(mg.x, 0., mg.y) * mix(.12, 1., gSnow));
  // полость темнее: сравниваем с соседями на 20 и 45 см
  #if SNOW_QUALITY > 0
  float s1 = 0., s2 = 0.; const float r1 = 3.2 / ${N}., r2 = 7.5 / ${N}.;
  s1 += texture2D(uField, fuv + vec2(r1, 0.)).r + texture2D(uField, fuv - vec2(r1, 0.)).r + texture2D(uField, fuv + vec2(0., r1)).r + texture2D(uField, fuv - vec2(0., r1)).r;
  s2 += texture2D(uField, fuv + vec2(r2, r2)).r + texture2D(uField, fuv - vec2(r2, r2)).r + texture2D(uField, fuv + vec2(-r2, r2)).r + texture2D(uField, fuv + vec2(r2, -r2)).r;
  gAo = 1. / (1. + max(0., s1 * .25 - fc.r) * 5.5 + max(0., s2 * .25 - fc.r) * 2.6);
  // самозатенение следов и канав: луч к солнцу по карте высот
  vec2 sd = uSunW.xz; float sl = max(length(sd), .001), tanA = uSunW.y / sl; sd /= sl;
  if (camD < 34. && tanA > 0.) {
    float t = .035, res = 1.;
    for (int i = 0; i < 11; i++) {
      float hh = texture2D(uField, fuv + sd * t / ${(N * CELL).toFixed(1)}).r;
      res = min(res, 1. + (vWPos.y + .008 + tanA * t - hh) * 9. / t * .35);
      t *= 1.42;
    }
    gShadow = mix(smoothstep(0., 1., res), 1., smoothstep(24., 34., camD));
  }
  #endif
  vec3 snowCol = mix(vec3(.905,.93,.965), vec3(.80,.865,.94), gPack * .75) * (.965 + .07 * vN);
  vec3 dirt = mix(vec3(.16,.125,.085), vec3(.27,.235,.13), texture2D(uNoise, vWPos.xz * .9).b);
  // лёд: глубина, белёсые трещины, пузырьки
  float cr = abs(texture2D(uNoise, vWPos.xz * .045 + .3).b - .5), cr2 = abs(texture2D(uNoise, vWPos.xz * .11 + .7).b - .5);
  vec3 iceCol = mix(vec3(.10,.23,.31), vec3(.24,.43,.50), texture2D(uNoise, vWPos.xz * .03).b);
  iceCol += vec3(.45,.55,.6) * (smoothstep(.012, .0, cr) * .5 + smoothstep(.01, .0, cr2) * .28);
  vec3 under = mix(dirt, iceCol, gIce);
  diffuseColor.rgb = mix(under, snowCol, gSnow);
  roughnessFactor = mix(mix(.95, .13, gIce), mix(.92, .62, gPack), gSnow);
  nW = normalize(mix(mix(nW, vec3(mg.x * .05, 1., mg.y * .05), gIce), nW, gSnow));
  vec3 normal = normalize((viewMatrix * vec4(nW, 0.)).xyz);
  vec3 nonPerturbedNormal = normal;
`;

const OBJ_NORMAL = /* glsl */ `
  vec3 normal = normalize(vNormal);
  #ifdef DOUBLE_SIDED
  normal *= gl_FrontFacing ? 1. : -1.;
  #endif
  vec3 nonPerturbedNormal = normal;
  float camD = length(vViewPosition);
  vec3 oN = normalize(inverseTransformDirection(normal, viewMatrix));
  float nearK = 1. - smoothstep(10., 32., camD);
  vec3 mn = triNoise(SNOW_P * .9, oN) * .42 + triNoise(SNOW_P * 3.3 + 2., oN) * .34 * nearK;
  normal = normalize(normal + (viewMatrix * vec4(mn, 0.)).xyz * uDetail);
  gPack = SNOW_PACK;
  diffuseColor.rgb = mix(vec3(.905,.93,.965), vec3(.82,.88,.95), gPack * .7);
`;

const ROCK = /* glsl */ `
  {
    float rn = texture2D(uNoise, vWPos.xz * .006).b * .55 + texture2D(uNoise, vec2(vWPos.x + vWPos.z, vWPos.y * 2.2) * .017).b * .45;
    float st = smoothstep(.80, .62, oN.y + (rn - .5) * .75) * smoothstep(70., 170., length(vWPos.xz));
    gSnow = 1. - st;
    diffuseColor.rgb = mix(diffuseColor.rgb, mix(vec3(.10,.115,.145), vec3(.23,.235,.255), rn), st);
  }
`;

/** Просвечивание, тень от рельефа и блёстки — в расчёт света от солнца. */
const lightsChunk = THREE.ShaderChunk.lights_fragment_begin.replace(
  /getDirectionalLightInfo\( directionalLight, directLight \);([\s\S]*?)RE_Direct\(/,
  (_m, mid) => `getDirectionalLightInfo( directionalLight, directLight );${mid}
    directLight.color *= gShadow;
    #if UNROLLED_LOOP_INDEX == 0
    {
      float ndl = dot( geometryNormal, directLight.direction );
      float wrap = saturate( ( ndl + .55 ) / 1.55 ) - saturate( ndl );
      float back = pow( saturate( dot( geometryViewDir, - directLight.direction ) ), 3. );
      reflectedLight.directDiffuse += directLight.color * uSss * wrap * ( .11 + .10 * back ) * gSnow;
      vec3 hv = normalize( directLight.direction + geometryViewDir );
      vec3 wn = inverseTransformDirection( geometryNormal, viewMatrix ), wh = inverseTransformDirection( hv, viewMatrix );
      float gl = glints( SNOW_P, wn, wh, camD ) * ( 1. - smoothstep( 16., 40., camD ) ) * saturate( ndl * 4. + .2 );
      reflectedLight.directSpecular += directLight.color * gl * 5.5 * uSparkle * gSnow;
    }
    #endif
    RE_Direct(`,
);

export interface SnowOpts {
  mode: Mode;
  pack?: number;
  instancedOffset?: boolean;
  /** Скалы на крутых дальних склонах. */
  rock?: boolean;
  /** Дополнительный код вершинного шейдера после begin_vertex. */
  vertex?: string;
  vertexPars?: string;
  uniforms?: Record<string, THREE.IUniform>;
  side?: THREE.Side;
}

export function makeSnowMaterial(o: SnowOpts) {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0, side: o.side ?? THREE.FrontSide });
  mat.defines = { ...mat.defines, SNOW_QUALITY: 1 };
  if (o.mode === 'field') mat.defines.SNOW_FIELD = '';
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, snowUniforms, o.uniforms);
    const P = o.mode === 'object' ? 'vOPos' : 'vWPos';
    const pack = (o.pack ?? 0.25).toFixed(3);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vWPos;\nvarying vec3 vOPos;\n${o.vertexPars ?? ''}
      ${o.mode === 'field' ? 'uniform highp sampler2D uField;\nattribute vec2 iOff;' : ''}`)
      .replace(
        '#include <begin_vertex>',
        o.mode === 'field'
          ? `vec2 fcell = clamp(position.xz + iOff, 0., ${N - 1}.);
             float fh = texelFetch(uField, ivec2(fcell + .5), 0).r;
             vec3 transformed = vec3(${(-HALF).toFixed(1)} + fcell.x * ${CELL}, fh - position.y, ${(-HALF).toFixed(1)} + fcell.y * ${CELL});`
          : `#include <begin_vertex>\n${o.vertex ?? ''}`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
        { vec4 wp_ = vec4(transformed, 1.);
          vOPos = transformed;
          #ifdef USE_INSTANCING
          vOPos = transformed + instanceMatrix[3].xyz * 3.7 * ${o.mode === 'object' ? '0.' : '1.'};
          wp_ = instanceMatrix * wp_;
          #endif
          vWPos = (modelMatrix * wp_).xyz; }`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\n#define SNOW_P ${P}\n#define SNOW_PACK ${pack}`)
      .replace('#include <lights_physical_pars_fragment>', `#include <lights_physical_pars_fragment>\n${PARS}`)
      .replace('#include <normal_fragment_begin>', o.mode === 'field' ? FIELD_NORMAL : OBJ_NORMAL + (o.rock ? ROCK : ''))
      .replace('#include <lights_fragment_begin>', lightsChunk)
      .replace(
        '#include <aomap_fragment>',
        `#include <aomap_fragment>
        // в полостях остаётся рассеянный синий свет
        reflectedLight.indirectDiffuse *= mix(vec3(gAo * gAo * .8, gAo * .93, min(1., gAo * 1.04)), vec3(1.), smoothstep(.9, 1., gAo));
        reflectedLight.directDiffuse *= mix(.72, 1., gAo);
        reflectedLight.indirectSpecular *= mix(gAo * .35, 1., gIce * (1. - gSnow));`,
      );
  };
  mat.customProgramCacheKey = () => `snow-${o.mode}-${o.pack ?? ''}-${o.vertex ?? ''}-${o.rock ? 1 : 0}`;
  return mat;
}
