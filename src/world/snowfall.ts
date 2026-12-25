import * as THREE from 'three';
import { snowUniforms } from '../snow/material';

/** Падающий снег: частицы живут в коробке вокруг камеры и считаются на GPU. */
export class Snowfall {
  points: THREE.Points;
  private u = {
    uTime: snowUniforms.uTime,
    uCam: { value: new THREE.Vector3() },
    uDrift: { value: new THREE.Vector3() },
    uAmt: { value: 0 },
    uCol: { value: new THREE.Color(1, 1, 1) },
    uPx: { value: 800 },
  };
  constructor(count = 24000) {
    const g = new THREE.BufferGeometry();
    const p = new Float32Array(count * 3), r = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      p[i * 3] = Math.random(); p[i * 3 + 1] = Math.random(); p[i * 3 + 2] = Math.random();
      r[i * 4] = Math.random(); r[i * 4 + 1] = Math.random(); r[i * 4 + 2] = Math.random(); r[i * 4 + 3] = i / count;
    }
    g.setAttribute('position', new THREE.BufferAttribute(p, 3));
    g.setAttribute('aR', new THREE.BufferAttribute(r, 4));
    const m = new THREE.ShaderMaterial({
      uniforms: this.u,
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        attribute vec4 aR; uniform vec3 uCam, uDrift; uniform float uTime, uAmt, uPx; varying float vA;
        void main(){
          vec3 B = vec3(22., 13., 22.);
          float fall = 1. + aR.x * .8;
          vec3 p = position * B + uDrift * vec3(1., fall, 1.);
          p.x += sin(uTime * (.6 + aR.y) + aR.z * 40.) * .35;
          p.z += cos(uTime * (.5 + aR.z) + aR.y * 40.) * .35;
          p = mod(p - uCam + B * .5, B) - B * .5;
          float d = length(p);
          vec4 mv = viewMatrix * vec4(p + uCam, 1.);
          gl_Position = projectionMatrix * mv;
          float s = .010 + aR.y * aR.y * .024;
          gl_PointSize = clamp(uPx * s / max(.4, -mv.z), 1.2, 42.);
          vA = step(aR.w, uAmt) * smoothstep(11., 7.5, d) * smoothstep(.2, .8, d) * (.5 + .5 * aR.x);
          if (vA < .01) gl_Position = vec4(2., 2., 2., 1.);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uCol; varying float vA;
        void main(){ float d = length(gl_PointCoord - .5); float a = smoothstep(.5, .12, d) * vA; if (a < .01) discard; gl_FragColor = vec4(uCol, a); }`,
    });
    this.points = new THREE.Points(g, m);
    this.points.frustumCulled = false;
    this.points.renderOrder = 5;
  }
  update(dt: number, cam: THREE.Vector3, amount: number, wind: THREE.Vector3, light: THREE.Color, px: number) {
    this.u.uAmt.value += (amount - this.u.uAmt.value) * Math.min(1, dt * 0.8);
    this.u.uCam.value.copy(cam);
    this.u.uDrift.value.x += wind.x * dt * 0.9;
    this.u.uDrift.value.z += wind.z * dt * 0.9;
    this.u.uDrift.value.y -= (0.85 + wind.length() * 0.12) * dt;
    this.u.uCol.value.copy(light);
    this.u.uPx.value = px;
    this.points.visible = this.u.uAmt.value > 0.002;
  }
}
