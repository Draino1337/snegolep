import * as THREE from 'three';
import { snowUniforms } from '../snow/material';

/** Древесина: волокна вдоль оси + иней на верхних гранях. */
export function wood(color: number, dark: number, axis: 'x' | 'y' | 'z' = 'x', frost = 0.5) {
  const m = new THREE.MeshStandardMaterial({ color, roughness: 0.86 });
  const d = new THREE.Color(dark);
  m.onBeforeCompile = (s) => {
    s.uniforms.uNoise = snowUniforms.uNoise;
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vLP; varying vec3 vWN;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vLP = position; vWN = normal;
        #ifdef USE_INSTANCING
        vLP += instanceMatrix[3].xyz * 1.7; vWN = mat3(instanceMatrix) * vWN;
        #endif
        vWN = normalize(mat3(modelMatrix) * vWN);`);
    const p = axis === 'x' ? 'vec2(vLP.x*.35, (vLP.y+vLP.z)*3.1)' : axis === 'y' ? 'vec2(vLP.y*.35, (vLP.x+vLP.z)*3.1)' : 'vec2(vLP.z*.35, (vLP.y+vLP.x)*3.1)';
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vLP; varying vec3 vWN; uniform sampler2D uNoise;')
      .replace('#include <color_fragment>', `#include <color_fragment>
        float gr = texture2D(uNoise, ${p}).b, g2 = texture2D(uNoise, ${p} * vec2(2.,4.)).b;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(${d.r.toFixed(4)},${d.g.toFixed(4)},${d.b.toFixed(4)}), smoothstep(.35,.75, gr*.6+g2*.4));
        float fr = smoothstep(.45, .95, vWN.y + (g2 - .5) * .5) * ${frost.toFixed(2)};
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.88,.92,.97), fr);`);
  };
  m.customProgramCacheKey = () => `wood-${dark}-${axis}-${frost}`;
  return m;
}

export const M = {
  log: wood(0x7a5030, 0x3c2415, 'x', 0.35),
  plank: wood(0x9c6c40, 0x5b371d, 'x', 0.3),
  post: wood(0x6a4a30, 0x38241a, 'y', 0.5),
  darkWood: wood(0x4a3122, 0x24160e, 'x', 0.2),
  stone: new THREE.MeshStandardMaterial({ color: 0x5d6066, roughness: 0.95 }),
  iron: new THREE.MeshStandardMaterial({ color: 0x2a2d33, roughness: 0.55, metalness: 0.8 }),
  tin: new THREE.MeshStandardMaterial({ color: 0xc9ced6, roughness: 0.32, metalness: 0.9 }),
  red: new THREE.MeshStandardMaterial({ color: 0xc0282d, roughness: 0.7 }),
  coal: new THREE.MeshStandardMaterial({ color: 0x0d0e11, roughness: 0.55, metalness: 0.05 }),
  black: new THREE.MeshStandardMaterial({ color: 0x16171c, roughness: 0.75 }),
  white: new THREE.MeshStandardMaterial({ color: 0xf2f4f7, roughness: 0.9 }),
};
