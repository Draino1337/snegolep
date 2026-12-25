import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ALL, G, RAPIER, Tag, groups, setTag, world } from '../core/physics';
import { TAU, clamp, mulberry, noise2, noise3, rand } from '../core/util';
import type { Fx } from '../snow/fx';
import type { SnowField } from '../snow/field';
import { makeSnowMaterial, snowUniforms } from '../snow/material';
import { M } from './materials';
import { BOUND, SPOTS } from './terrain';
import type { Trees } from './trees';

export interface Prop {
  body: RAPIER.RigidBody;
  obj: THREE.Object3D;
  r: number;
  mass: number;
  p0: THREE.Vector3; p1: THREE.Vector3;
  q0: THREE.Quaternion; q1: THREE.Quaternion;
  home?: { p: THREE.Vector3; q: THREE.Quaternion };
  age: number;
  ttl: number;
  down: boolean;
}

/** Мягкий столб частиц: дым или пламя, целиком на GPU. */
class Plume {
  points: THREE.Points;
  constructor(n: number, o: { h: number; r: number; size: number; life: number; fire: boolean; spread: number }, private wind: { value: THREE.Vector3 }, px: { value: number }, tint: { value: THREE.Color }) {
    const g = new THREE.BufferGeometry(), a = new Float32Array(n * 4);
    for (let i = 0; i < a.length; i++) a[i] = Math.random();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    g.setAttribute('aR', new THREE.BufferAttribute(a, 4));
    const m = new THREE.ShaderMaterial({
      uniforms: { uTime: snowUniforms.uTime, uWind: this.wind, uPx: px, uTint: tint },
      transparent: true, depthWrite: false, blending: o.fire ? THREE.AdditiveBlending : THREE.NormalBlending,
      vertexShader: `attribute vec4 aR; uniform float uTime, uPx; uniform vec3 uWind; varying float vL; varying float vR;
        void main(){ float t = fract(uTime / ${o.life.toFixed(2)} * (.8 + aR.w * .4) + aR.x); vL = t; vR = aR.z;
          float an = aR.y * 6.283 + t * 2. * (aR.z - .5); float rr = ${o.r.toFixed(3)} * sqrt(aR.z) * ${o.fire ? '(1. - t * .75)' : '(1. + t * ' + o.spread.toFixed(1) + ')'};
          vec3 p = vec3(cos(an) * rr, t * ${o.h.toFixed(2)} * (.6 + .5 * aR.w), sin(an) * rr);
          p.xz += uWind.xz * t * t * ${o.fire ? '.06' : '.9'} + vec2(sin(uTime * 3. + aR.x * 30.), cos(uTime * 2.6 + aR.y * 30.)) * t * ${o.fire ? '.05' : '.12'};
          vec4 mv = modelViewMatrix * vec4(p, 1.); gl_Position = projectionMatrix * mv;
          gl_PointSize = clamp(uPx * ${o.size.toFixed(3)} * ${o.fire ? '(1.1 - t * .8)' : '(.5 + t * 2.6)'} / max(.3, -mv.z), 1., 500.); }`,
      fragmentShader: `varying float vL, vR; uniform vec3 uTint; void main(){ float d = length(gl_PointCoord - .5) * 2.; if (d > 1.) discard;
        ${o.fire
          ? 'vec3 c = mix(vec3(1., .72, .26), vec3(1., .16, .02), smoothstep(.0, .75, vL + vR * .15)); float a = pow(1. - d, 1.4) * (1. - vL) * .6; gl_FragColor = vec4(c * 3.6 * a, a);'
          : 'float a = pow(1. - d, 1.3) * smoothstep(0., .12, vL) * (1. - vL) * .20; gl_FragColor = vec4(uTint, a);'} }`,
    });
    this.points = new THREE.Points(g, m);
    this.points.frustumCulled = false;
    this.points.renderOrder = 4;
  }
}

export class Yard {
  props: Prop[] = [];
  cans: Prop[] = [];
  plates: Prop[] = [];
  lights: THREE.PointLight[] = [];
  px = { value: 800 };
  smokeTint = { value: new THREE.Color(0.7, 0.72, 0.78) };
  onCan: ((n: number, total: number) => void) | null = null;
  private wind = { value: new THREE.Vector3() };
  private snowMat = makeSnowMaterial({ mode: 'world', pack: 0.12 });
  private bulbs!: THREE.InstancedMesh;
  private bulbBase: THREE.Color[] = [];
  private bulbT = 0;
  private winMat = new THREE.MeshBasicMaterial({ color: 0xffb45e });
  private lampMat = new THREE.MeshBasicMaterial({ color: 0xffc274 });
  private roof: { mesh: THREE.Mesh; amount: number; side: number }[] = [];
  private cabin = new THREE.Group();
  private fireLight!: THREE.PointLight;
  private star!: THREE.Mesh;
  private canCheck = 0;
  private canMat!: THREE.Material[];

  constructor(private scene: THREE.Scene, private field: SnowField, private fx: Fx, private trees: Trees) {
    this.buildCabin();
    this.buildFence();
    this.buildLamps();
    this.buildFire();
    this.buildRange();
    this.buildGarland();
  }

  private add(o: THREE.Object3D, shadow = true) {
    o.traverse((c) => {
      if ((c as THREE.Mesh).isMesh) {
        c.castShadow = shadow;
        c.receiveShadow = true;
      }
    });
    this.scene.add(o);
    return o;
  }

  private fixed(desc: RAPIER.ColliderDesc, p: THREE.Vector3, q: THREE.Quaternion, tag: Tag) {
    const c = world.createCollider(desc.setTranslation(p.x, p.y, p.z).setRotation(q).setFriction(0.7).setCollisionGroups(groups(G.STATIC, ALL)));
    setTag(c, tag);
    return c;
  }

  // ───────────────────────── дом ─────────────────────────
  private buildCabin() {
    const { x, z, yaw } = SPOTS.cabin;
    const W = 5.4, D = 4.4, H = 2.35, RH = 1.75, EAVE = 0.62;
    const y = this.field.ground(x, z) - 0.05;
    const g = this.cabin;
    g.position.set(x, y, z);
    g.rotation.y = yaw;

    // брёвна сруба
    const logs: THREE.BufferGeometry[] = [], ends: THREE.BufferGeometry[] = [];
    const r = 0.13, rows = Math.round(H / (r * 1.78));
    const rnd = mulberry(3);
    for (let i = 0; i < rows; i++) {
      const ly = 0.16 + i * r * 1.78;
      for (const s of [-1, 1]) {
        const a = new THREE.CylinderGeometry(r * (0.95 + rnd() * 0.1), r * (0.95 + rnd() * 0.1), W + 0.5, 12).rotateZ(Math.PI / 2).translate(0, ly, (s * D) / 2);
        const b = new THREE.CylinderGeometry(r * (0.95 + rnd() * 0.1), r * (0.95 + rnd() * 0.1), D + 0.5, 12).rotateX(Math.PI / 2).translate((s * W) / 2, ly + r * 0.85, 0);
        logs.push(a);
        ends.push(b);
      }
    }
    // фронтоны
    for (const s of [-1, 1])
      for (let i = 0; i < 7; i++) {
        const f = i / 7, w = D * (1 - f) + 0.1;
        ends.push(new THREE.CylinderGeometry(r, r, w, 10).rotateX(Math.PI / 2).translate((s * W) / 2, H + 0.12 + f * RH, 0));
      }
    g.add(new THREE.Mesh(mergeGeometries(logs), M.log), new THREE.Mesh(mergeGeometries(ends), M.log));

    // крыша: доски + толстая снежная шапка
    const ang = Math.atan2(RH + 0.1, D / 2), L = Math.hypot(RH + 0.1, D / 2) + EAVE;
    for (const s of [-1, 1]) {
      const slab = new THREE.Mesh(new THREE.BoxGeometry(W + 1.3, 0.09, L), M.darkWood);
      const c = new THREE.Vector3(0, H + RH + 0.2 - (Math.sin(ang) * L) / 2, (s * Math.cos(ang) * L) / 2);
      slab.position.copy(c);
      slab.rotation.x = s * ang;
      g.add(slab);
      const sg = new THREE.BoxGeometry(W + 1.36, 1, L + 0.06, 46, 4, 26);
      const p = sg.attributes.position;
      for (let i = 0; i < p.count; i++) {
        let vx = p.getX(i), vy = p.getY(i) + 0.5, vz = p.getZ(i);
        const ex = 1 - Math.pow(Math.abs(vx) / (W / 2 + 0.68), 14), ez = 1 - Math.pow(Math.abs(vz) / (L / 2 + 0.03), s * vz > 0 ? 12 : 60);
        const th = (0.30 + 0.07 * noise2(vx * 0.8, vz * 0.9 + s * 9) + 0.05 * noise2(vx * 2.3, vz * 2)) * Math.pow(Math.max(0, ex), 0.4) * Math.pow(Math.max(0, ez), 0.4);
        // у карниза снег нависает
        const over = s * vz > L / 2 - 0.3 ? (s * vz - (L / 2 - 0.3)) * 0.35 : 0;
        p.setXYZ(i, vx, 0.03 + vy * th - over * (0.5 + 0.5 * noise2(vx * 1.7, 3)), vz);
      }
      sg.computeVertexNormals();
      const snow = new THREE.Mesh(sg, this.snowMat);
      snow.position.copy(c);
      snow.rotation.x = s * ang;
      g.add(snow);
      this.roof.push({ mesh: snow, amount: 1, side: s });
    }
    // конёк
    const ridge = new THREE.Mesh(new THREE.CapsuleGeometry(0.2, W + 0.9, 6, 14).rotateZ(Math.PI / 2), this.snowMat);
    ridge.position.set(0, H + RH + 0.36, 0);
    ridge.scale.y = 0.75;
    g.add(ridge);

    // дверь, крыльцо, окна
    const front = D / 2 + r + 0.02;
    const door = new THREE.Mesh(new THREE.BoxGeometry(0.95, 1.85, 0.09), M.plank);
    door.position.set(-1.25, 1.05, front);
    const knob = new THREE.Mesh(new THREE.SphereGeometry(0.035, 12, 8), M.tin);
    knob.position.set(-0.9, 1.05, front + 0.07);
    const step = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.22, 0.7), M.plank);
    step.position.set(-1.25, 0.08, front + 0.35);
    g.add(door, knob, step);
    const win = (px: number, py: number, pz: number, ry: number) => {
      const w = new THREE.Group();
      w.add(new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.9, 0.04), this.winMat));
      const bar = (sx: number, sy: number, x0: number, y0: number, mat: THREE.Material = M.white) => {
        const b = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, 0.09), mat);
        b.position.set(x0, y0, 0.02);
        w.add(b);
      };
      bar(1.16, 0.09, 0, 0.47); bar(1.16, 0.09, 0, -0.47); bar(0.09, 1.0, 0.54, 0); bar(0.09, 1.0, -0.54, 0);
      bar(0.045, 0.9, 0, 0); bar(1.0, 0.045, 0, 0.1);
      for (const s of [-1, 1]) bar(0.34, 1.02, s * 0.78, 0, M.red);
      const sill = new THREE.Mesh(new THREE.CapsuleGeometry(0.075, 1.02, 4, 10).rotateZ(Math.PI / 2), this.snowMat);
      sill.position.set(0, -0.40, 0.09);
      w.add(sill);
      w.position.set(px, py, pz);
      w.rotation.y = ry;
      g.add(w);
    };
    win(1.0, 1.35, front, 0);
    win(W / 2 + r + 0.02, 1.4, 0, Math.PI / 2);
    win(-W / 2 - r - 0.02, 1.4, 0, -Math.PI / 2);

    // еловый венок на двери
    const wreath = new THREE.Mesh(new THREE.TorusGeometry(0.19, 0.055, 8, 28), new THREE.MeshStandardMaterial({ color: 0x1f4a2c, roughness: 1, flatShading: true }));
    wreath.position.set(-1.25, 1.55, front + 0.08);
    const bow = new THREE.Mesh(new THREE.SphereGeometry(0.05, 10, 8), M.red);
    bow.position.set(-1.25, 1.36, front + 0.13);
    g.add(wreath, bow);

    // труба и дым
    const ch = new THREE.Mesh(new THREE.BoxGeometry(0.55, 1.5, 0.55), M.stone);
    ch.position.set(1.5, H + RH + 0.15, -0.8);
    const cap = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.14, 0.7), this.snowMat);
    cap.position.set(1.5, H + RH + 0.94, -0.8);
    g.add(ch, cap);
    const smoke = new Plume(90, { h: 5.5, r: 0.12, size: 0.5, life: 7, fire: false, spread: 6 }, this.wind, this.px, this.smokeTint);
    smoke.points.position.set(1.5, H + RH + 1.0, -0.8);
    g.add(smoke.points);

    // сосульки
    const ic: THREE.BufferGeometry[] = [];
    for (let i = 0; i < 34; i++) {
      const l = 0.1 + rnd() * rnd() * 0.5;
      ic.push(new THREE.ConeGeometry(0.018 + l * 0.03, l, 6).rotateX(Math.PI).translate(-W / 2 - 0.5 + rnd() * (W + 1), H - 0.30 - l / 2, D / 2 + Math.cos(ang) * EAVE - 0.03));
    }
    g.add(new THREE.Mesh(mergeGeometries(ic), new THREE.MeshPhysicalMaterial({ color: 0xcfe6f5, roughness: 0.08, metalness: 0, transparent: true, opacity: 0.72 })));

    // фонарь у двери
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.085, 14, 10), this.lampMat);
    lamp.position.set(-0.45, 1.95, front + 0.12);
    g.add(lamp);
    this.add(g);
    g.updateMatrixWorld(true);
    const pl = new THREE.PointLight(0xffa550, 14, 13, 1.7);
    pl.position.copy(g.localToWorld(new THREE.Vector3(-0.2, 1.9, front + 0.75)));
    this.scene.add(pl);
    this.lights.push(pl);

    // коллайдеры
    const q = g.quaternion.clone();
    const at = (a: number, b: number, c: number) => g.localToWorld(new THREE.Vector3(a, b, c));
    this.fixed(RAPIER.ColliderDesc.cuboid(W / 2 + r, H / 2 + 0.2, D / 2 + r), at(0, H / 2, 0), q, { kind: 'house' });
    for (const s of [-1, 1]) {
      const c = at(0, H + RH + 0.2 - (Math.sin(ang) * L) / 2 + 0.12, (s * Math.cos(ang) * L) / 2);
      const rq = q.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), s * ang));
      const idx = s === -1 ? 0 : 1;
      this.fixed(RAPIER.ColliderDesc.cuboid(W / 2 + 0.65, 0.14, L / 2), c, rq, { kind: 'snow', onHit: (p) => this.roofSlide(idx, new THREE.Vector3(p.x, p.y, p.z)) });
    }
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    this.field.carveStatic((px, pz) => {
      const dx = px - x, dz = pz - z, lx = dx * c - dz * sn, lz = dx * sn + dz * c;
      const o = Math.max(Math.abs(lx) - W / 2 - 0.1, Math.abs(lz) - D / 2 - 0.1);
      return clamp(o * 2.2 + 0.1, 0, 1);
    }, x - 5, z - 5, x + 5, z + 5);
  }

  /** Лавина с крыши. */
  private roofSlide(i: number, p: THREE.Vector3) {
    const r = this.roof[i];
    if (r.amount < 0.25) return;
    r.amount -= 0.12;
    r.mesh.scale.y = 0.15 + 0.85 * r.amount;
    const l = this.cabin.worldToLocal(p.clone());
    for (let k = 0; k < 9; k++) {
      const w = this.cabin.localToWorld(new THREE.Vector3(l.x + rand(-0.9, 0.9), 2.25, r.side * 2.8));
      const out = new THREE.Vector3(0, 0, r.side).applyQuaternion(this.cabin.quaternion);
      this.fx.chunk(w, out.multiplyScalar(rand(0.4, 1.4)).setY(rand(-0.6, 0)), rand(0.4, 1.8));
      this.fx.burst(w, new THREE.Vector3(0, -0.4, 0), { grains: 40, powder: 7, speed: 1, kg: 0.6, spread: 0.3 });
    }
    this.fx.sound?.('slide', p, 1, 0.8);
  }

  // ───────────────────────── ограда ─────────────────────────
  private buildFence() {
    const B = BOUND + 1, step = 2.5, n = Math.round((B * 2) / step);
    const posts: THREE.Vector3[] = [];
    for (let s = 0; s < 4; s++)
      for (let i = 0; i < n; i++) {
        const t = -B + (i * B * 2) / n;
        const [x, z] = s === 0 ? [t, -B] : s === 1 ? [B, t] : s === 2 ? [-t, B] : [-B, -t];
        posts.push(new THREE.Vector3(x, this.field.ground(x, z), z));
      }
    const pm = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.06, 0.075, 1.45, 8), M.post, posts.length);
    const cm = new THREE.InstancedMesh(new THREE.SphereGeometry(0.105, 12, 8), this.snowMat, posts.length);
    const rm = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.04, 0.045, 1, 7).rotateX(Math.PI / 2), M.log, posts.length * 2);
    const sm = new THREE.InstancedMesh(new THREE.CapsuleGeometry(0.05, 0.92, 4, 8).rotateX(Math.PI / 2), this.snowMat, posts.length * 2);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), F = new THREE.Vector3(0, 0, 1);
    posts.forEach((p, i) => {
      const lean = new THREE.Quaternion().setFromEuler(new THREE.Euler(noise2(i, 1) * 0.06, 0, noise2(i, 9) * 0.06));
      pm.setMatrixAt(i, m.compose(new THREE.Vector3(p.x, p.y + 0.6, p.z), lean, new THREE.Vector3(1, 1, 1)));
      cm.setMatrixAt(i, m.compose(new THREE.Vector3(p.x, p.y + 1.34, p.z), q.identity(), new THREE.Vector3(1, 0.75, 1)));
      const b = posts[(i + 1) % posts.length], d = b.clone().sub(p), l = d.length();
      q.setFromUnitVectors(F, d.clone().normalize());
      [0.68, 1.12].forEach((h, k) => {
        const c = p.clone().add(b).multiplyScalar(0.5);
        c.y += h + noise2(i * 3 + k, 4) * 0.04;
        rm.setMatrixAt(i * 2 + k, m.compose(c, q, new THREE.Vector3(1, 1, l)));
        c.y += 0.045;
        sm.setMatrixAt(i * 2 + k, m.compose(c, q, new THREE.Vector3(1, 0.8, l * 0.98)));
      });
    });
    for (const o of [pm, cm, rm, sm]) {
      o.castShadow = o.receiveShadow = true;
      o.frustumCulled = false;
      this.scene.add(o);
    }
    for (let s = 0; s < 4; s++) {
      const a = (s * Math.PI) / 2;
      this.fixed(RAPIER.ColliderDesc.cuboid(B + 1, 6, 0.3), new THREE.Vector3(Math.sin(a) * (B + 0.2), 2, Math.cos(a) * (B + 0.2)), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), a), { kind: 'wood' })
        .setCollisionGroups(groups(G.STATIC, G.SNOW | G.PROP | G.ITEM));
    }
  }

  // ───────────────────────── фонари ─────────────────────────
  private buildLamps() {
    const spots: [number, number, boolean][] = [[7.5, -6.5, true], [-10.5, 4.5, true], [8.6, 3.2, false], [-19, 5, false]];
    for (const [x, z, real] of spots) {
      const y = this.field.ground(x, z), g = new THREE.Group();
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.075, 3, 10), M.iron);
      pole.position.y = 1.5;
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.17, 0.35, 12), M.iron);
      base.position.y = 0.17;
      const glass = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.1, 0.36, 6), this.lampMat);
      glass.position.y = 3.16;
      const hat = new THREE.Mesh(new THREE.ConeGeometry(0.25, 0.2, 6), M.iron);
      hat.position.y = 3.44;
      const cap = new THREE.Mesh(new THREE.SphereGeometry(0.2, 16, 10, 0, TAU, 0, Math.PI / 2), this.snowMat);
      cap.position.y = 3.42;
      cap.scale.set(1.05, 0.85, 1.05);
      const cage: THREE.BufferGeometry[] = [];
      for (let i = 0; i < 6; i++) cage.push(new THREE.CylinderGeometry(0.01, 0.01, 0.38, 5).translate(Math.cos((i / 6) * TAU) * 0.14, 3.16, Math.sin((i / 6) * TAU) * 0.14));
      g.add(pole, base, glass, hat, cap, new THREE.Mesh(mergeGeometries(cage), M.iron));
      g.position.set(x, y, z);
      this.add(g);
      if (real) {
        const l = new THREE.PointLight(0xffb060, 20, 17, 1.6);
        l.position.set(x, y + 3.0, z);
        this.scene.add(l);
        this.lights.push(l);
      }
      this.fixed(RAPIER.ColliderDesc.cylinder(1.75, 0.09), new THREE.Vector3(x, y + 1.75, z), new THREE.Quaternion(), { kind: 'metal' });
    }
  }

  // ───────────────────────── костёр ─────────────────────────
  private buildFire() {
    const { x, z } = SPOTS.fire, y = this.field.ground(x, z), g = new THREE.Group(), rnd = mulberry(8);
    const stones: THREE.BufferGeometry[] = [];
    for (let i = 0; i < 11; i++) {
      const a = (i / 11) * TAU, s = new THREE.IcosahedronGeometry(0.12 + rnd() * 0.05, 1);
      const p = s.attributes.position;
      for (let k = 0; k < p.count; k++) {
        const f = 1 + 0.22 * noise3(p.getX(k) * 9 + i * 7, p.getY(k) * 9, p.getZ(k) * 9);
        p.setXYZ(k, p.getX(k) * f, p.getY(k) * f * 0.75, p.getZ(k) * f);
      }
      s.computeVertexNormals();
      stones.push(s.translate(Math.cos(a) * 0.52, 0.06, Math.sin(a) * 0.52));
    }
    g.add(new THREE.Mesh(mergeGeometries(stones), M.stone));
    for (let i = 0; i < 5; i++) {
      const l = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 0.75, 8), M.darkWood);
      const a = (i / 5) * TAU;
      l.position.set(Math.cos(a) * 0.17, 0.22, Math.sin(a) * 0.17);
      l.rotation.set(Math.sin(a) * 0.75, 0, -Math.cos(a) * -0.75);
      g.add(l);
    }
    const ember = new THREE.Mesh(new THREE.SphereGeometry(0.2, 12, 8), new THREE.MeshBasicMaterial({ color: new THREE.Color(3.2, 0.7, 0.12) }));
    ember.scale.y = 0.35;
    ember.position.y = 0.05;
    g.add(ember);
    g.position.set(x, y, z);
    this.add(g);
    const fire = new Plume(130, { h: 1.0, r: 0.24, size: 0.34, life: 0.95, fire: true, spread: 0 }, this.wind, this.px, this.smokeTint);
    fire.points.position.set(x, y + 0.1, z);
    const smoke = new Plume(36, { h: 4, r: 0.15, size: 0.34, life: 5, fire: false, spread: 5 }, this.wind, this.px, this.smokeTint);
    smoke.points.position.set(x, y + 0.9, z);
    this.scene.add(fire.points, smoke.points);
    this.fireLight = new THREE.PointLight(0xff7a2c, 26, 15, 1.6);
    this.fireLight.position.set(x, y + 0.75, z);
    this.scene.add(this.fireLight);
    this.fixed(RAPIER.ColliderDesc.cylinder(0.12, 0.6), new THREE.Vector3(x, y + 0.1, z), new THREE.Quaternion(), { kind: 'stone' });

    // брёвна-скамейки
    for (const a of [0.5, 2.5, 4.4]) {
      const bx = x + Math.cos(a) * 2.1, bz = z + Math.sin(a) * 2.1, by = this.field.ground(bx, bz) + 0.2;
      const b = new THREE.Group();
      b.add(new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.24, 1.7, 14).rotateZ(Math.PI / 2), M.log));
      const s = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 1.4, 6, 14).rotateZ(Math.PI / 2), this.snowMat);
      s.position.y = 0.14;
      s.scale.set(1, 0.65, 1);
      b.add(s);
      b.position.set(bx, by, bz);
      b.rotation.y = -a + Math.PI / 2;
      this.add(b);
      this.fixed(RAPIER.ColliderDesc.capsule(0.65, 0.24), b.position, b.quaternion.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2)), { kind: 'wood' });
    }
  }

  // ───────────────────────── тир ─────────────────────────
  private canTexture() {
    const c = document.createElement('canvas');
    c.width = 512;
    c.height = 200;
    const g = c.getContext('2d')!;
    g.fillStyle = '#f4f2ea';
    g.fillRect(0, 0, 512, 200);
    g.fillStyle = '#1c57a5';
    for (let i = 0; i < 16; i++) {
      g.beginPath(); g.moveTo(i * 32, 0); g.lineTo(i * 32 + 16, 46); g.lineTo(i * 32 + 32, 0); g.fill();
      g.beginPath(); g.moveTo(i * 32, 200); g.lineTo(i * 32 + 16, 154); g.lineTo(i * 32 + 32, 200); g.fill();
    }
    g.font = '800 44px Unbounded, Arial, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText('СГУЩЁНКА', 256, 102, 470);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  }

  private buildRange() {
    const { x, z, yaw } = SPOTS.range, y = this.field.ground(x, z);
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = yaw;
    const top = new THREE.Mesh(new THREE.BoxGeometry(2.3, 0.08, 0.7), M.plank);
    top.position.y = 0.98;
    g.add(top);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const l = new THREE.Mesh(new THREE.BoxGeometry(0.09, 1, 0.09), M.post);
      l.position.set(sx * 1.05, 0.48, sz * 0.26);
      g.add(l);
    }
    // рама с мишенями
    for (const sx of [-1, 1]) {
      const p = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.07, 2.9, 8), M.post);
      p.position.set(2.2 + (sx + 1) * 1.35, 1.4, 0);
      g.add(p);
    }
    const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 3.1, 8).rotateZ(Math.PI / 2), M.log);
    beam.position.set(3.55, 2.72, 0);
    const bs = new THREE.Mesh(new THREE.CapsuleGeometry(0.06, 2.9, 4, 8).rotateZ(Math.PI / 2), this.snowMat);
    bs.position.set(3.55, 2.77, 0);
    g.add(beam, bs);
    this.add(g);
    g.updateMatrixWorld(true);
    const at = (a: number, b: number, c: number) => g.localToWorld(new THREE.Vector3(a, b, c));
    this.fixed(RAPIER.ColliderDesc.cuboid(1.15, 0.5, 0.35), at(0, 0.52, 0), g.quaternion, { kind: 'wood' });
    this.fixed(RAPIER.ColliderDesc.cylinder(1.45, 0.07), at(2.2, 1.4, 0), g.quaternion, { kind: 'wood' });
    this.fixed(RAPIER.ColliderDesc.cylinder(1.45, 0.07), at(4.9, 1.4, 0), g.quaternion, { kind: 'wood' });

    // банки пирамидой
    const side = new THREE.MeshStandardMaterial({ map: this.canTexture(), roughness: 0.38, metalness: 0.35 });
    this.canMat = [side, M.tin, M.tin];
    const cr = 0.082, ch = 0.19;
    // у точного цилиндра в Rapier слишком грубое пятно контакта, пирамида расползается сама
    const hull = new Float32Array(16 * 6);
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * TAU, c = Math.cos(a) * cr, s = Math.sin(a) * cr;
      hull.set([c, -ch / 2, s, c, ch / 2, s], i * 6);
    }
    for (let row = 0, k = 0; row < 4; row++)
      for (let i = 0; i < 4 - row; i++, k++) {
        const p = at((i - (3 - row) / 2) * (cr * 2 + 0.012), 1.02 + ch / 2 + row * (ch + 0.002), 0);
        const mesh = new THREE.Mesh(new THREE.CylinderGeometry(cr, cr, ch, 24), this.canMat);
        const q = g.quaternion.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -Math.PI / 2 + noise2(k, 3) * 0.3));
        const pr = this.dynamic(mesh, RAPIER.ColliderDesc.convexHull(hull)!.setMass(0.16).setFriction(0.6).setRestitution(0.1), p, q, cr, 0.16, 'metal');
        pr.home = { p: p.clone(), q: q.clone() };
        pr.body.collider(0).setContactSkin(0.002);
        setTag(pr.body.collider(0), { kind: 'metal', ref: pr, wake: () => this.thaw() });
        this.cans.push(pr);
      }

    this.freeze();

    // подвешенные железные мишени
    const pc = document.createElement('canvas');
    pc.width = pc.height = 256;
    const cg = pc.getContext('2d')!;
    ['#c0282d', '#f4f2ea', '#c0282d', '#f4f2ea', '#c0282d'].forEach((c, i) => {
      cg.fillStyle = c;
      cg.beginPath();
      cg.arc(128, 128, 128 - i * 26, 0, TAU);
      cg.fill();
    });
    const pt = new THREE.CanvasTexture(pc);
    pt.colorSpace = THREE.SRGBColorSpace;
    const face = new THREE.MeshStandardMaterial({ map: pt, roughness: 0.5, metalness: 0.3 });
    [[2.85, 0.24], [3.6, 0.19], [4.25, 0.14]].forEach(([px, r]) => {
      const len = 0.75, p = at(px, 2.72 - len - r, 0);
      const o = new THREE.Group();
      o.add(new THREE.Mesh(new THREE.CylinderGeometry(r, r, 0.03, 32).rotateX(Math.PI / 2).rotateZ(Math.PI / 2), [M.iron, face, face]));
      for (const s of [-1, 1]) {
        const w = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, len + r * 0.4, 5), M.iron);
        w.position.set(s * r * 0.6, r * 0.8 + len / 2, 0);
        o.add(w);
      }
      const mass = 1.2 + r * 6;
      const pr = this.dynamic(o, RAPIER.ColliderDesc.cylinder(0.018, r).setRotation(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2)).setMass(mass).setRestitution(0.3), p, g.quaternion.clone(), r, mass, 'metal');
      pr.body.setAngularDamping(0.35);
      const anchor = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(p.x, p.y, p.z).setRotation(g.quaternion));
      const a = { x: 0, y: len + r, z: 0 };
      world.createImpulseJoint(RAPIER.JointData.revolute(a, a, { x: 1, y: 0, z: 0 }), anchor, pr.body, true);
      this.plates.push(pr);
    });

    // ящики
    [[-1.9, 0, 0.3], [-2.55, 0, -0.1], [-2.2, 0.62, 0.1]].forEach(([a, b, c], i) => {
      const s = 0.3, o = new THREE.Group();
      o.add(new THREE.Mesh(new THREE.BoxGeometry(s * 2, s * 2, s * 2), M.plank));
      for (const e of [-1, 1]) for (const f of [-1, 1]) {
        const e1 = new THREE.Mesh(new THREE.BoxGeometry(s * 2.06, 0.08, 0.08), M.darkWood);
        e1.position.set(0, e * (s - 0.03), f * (s - 0.02));
        const e2 = new THREE.Mesh(new THREE.BoxGeometry(0.08, s * 2.06, 0.08), M.darkWood);
        e2.position.set(e * (s - 0.03), 0, f * (s - 0.02));
        o.add(e1, e2);
      }
      const p = at(a, b + 0.62, c);
      this.dynamic(o, RAPIER.ColliderDesc.cuboid(s, s, s).setMass(9).setFriction(0.7), p, g.quaternion.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), i * 0.4)), s, 9, 'wood');
    });
  }

  /** Динамический предмет с интерполяцией и опорой на снег. CCD только у летящих: стопки он расшатывает. */
  dynamic(obj: THREE.Object3D, col: RAPIER.ColliderDesc, p: THREE.Vector3, q: THREE.Quaternion, r: number, mass: number, kind: Tag['kind'], ttl = Infinity, vel?: THREE.Vector3) {
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(p.x, p.y, p.z).setRotation(q).setCcdEnabled(ttl < Infinity).setAngularDamping(0.4).setLinearDamping(0.05));
    if (vel) {
      body.setLinvel(vel, true);
      body.setAngvel({ x: rand(-5, 5), y: rand(-5, 5), z: rand(-5, 5) }, true);
    }
    const c = world.createCollider(col.setCollisionGroups(groups(G.PROP, ALL)), body);
    body.recomputeMassPropertiesFromColliders();
    obj.position.copy(p);
    obj.quaternion.copy(q);
    this.add(obj);
    const pr: Prop = { body, obj, r, mass, p0: p.clone(), p1: p.clone(), q0: q.clone(), q1: q.clone(), age: 0, ttl, down: false };
    setTag(c, { kind, ref: pr });
    this.props.push(pr);
    return pr;
  }

  private frozen = false;
  /** Пирамида стоит намертво, пока её не заденут: мелкие стопки иначе медленно расползаются. */
  private freeze() {
    this.frozen = true;
    for (const c of this.cans) c.body.setBodyType(RAPIER.RigidBodyType.Fixed, false);
  }
  thaw() {
    if (!this.frozen) return;
    this.frozen = false;
    for (const c of this.cans) c.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
  }

  resetCans() {
    this.thaw();
    for (const c of this.cans) {
      const h = c.home!;
      c.body.setTranslation(h.p, true);
      c.body.setRotation(h.q, true);
      c.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      c.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      c.p0.copy(h.p); c.p1.copy(h.p); c.q0.copy(h.q); c.q1.copy(h.q);
      c.down = false;
    }
    this.freeze();
  }
  get cansDown() {
    return this.cans.filter((c) => c.down).length;
  }

  // ───────────────────────── гирлянда ─────────────────────────
  private buildGarland() {
    const t = this.trees.list[0], n = 130;
    const mat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    this.bulbs = new THREE.InstancedMesh(new THREE.SphereGeometry(0.035, 10, 8), mat, n);
    const m = new THREE.Matrix4(), cols = [0xff3b30, 0xffb02e, 0x35c759, 0x2f8bff, 0xff5fa2];
    for (let i = 0; i < n; i++) {
      const f = i / n, a = f * TAU * 8.5, y = t.y + t.h * (0.2 + 0.74 * f);
      const rr = t.r * Math.pow(1 - f, 0.85) * 0.86 + 0.06;
      m.makeTranslation(t.x + Math.cos(a) * rr, y - rr * 0.32, t.z + Math.sin(a) * rr);
      m.scale(new THREE.Vector3(1, 1.35, 1));
      this.bulbs.setMatrixAt(i, m);
      const c = new THREE.Color(cols[i % cols.length]);
      this.bulbBase.push(c);
      this.bulbs.setColorAt(i, c);
    }
    this.bulbs.frustumCulled = false;
    this.scene.add(this.bulbs);
    const sh = new THREE.Shape();
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * TAU + Math.PI / 2, r = i % 2 ? 0.13 : 0.31;
      i ? sh.lineTo(Math.cos(a) * r, Math.sin(a) * r) : sh.moveTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    this.star = new THREE.Mesh(new THREE.ExtrudeGeometry(sh, { depth: 0.05, bevelSize: 0.03, bevelThickness: 0.04, bevelSegments: 2 }).translate(0, 0, -0.025), new THREE.MeshStandardMaterial({ color: 0xd4141c, emissive: 0xff2a1a, emissiveIntensity: 1.6, roughness: 0.4 }));
    this.star.position.set(t.x, t.y + t.h * 0.985 + 0.2, t.z);
    this.add(this.star);
  }

  // ───────────────────────── шаги ─────────────────────────
  preStep(dt: number) {
    for (const p of this.props) {
      if (p.body.isSleeping()) continue;
      const t = p.body.translation(), v = p.body.linvel();
      const c = this.field.interactSphere(t.x, t.y, t.z, p.r);
      if (c.area <= 0) continue;
      const J = Math.min(c.force * dt, p.mass * (9.81 * dt + Math.max(0, -v.y)));
      p.body.applyImpulse({ x: -v.x * p.mass * 0.09, y: J, z: -v.z * p.mass * 0.09 }, true);
      const w = p.body.angvel();
      p.body.setAngvel({ x: w.x * 0.9, y: w.y * 0.9, z: w.z * 0.9 }, true);
    }
  }

  postStep(dt: number) {
    for (let i = this.props.length - 1; i >= 0; i--) {
      const p = this.props[i];
      p.age += dt;
      p.p0.copy(p.p1);
      p.q0.copy(p.q1);
      const t = p.body.translation(), q = p.body.rotation();
      p.p1.set(t.x, t.y, t.z);
      p.q1.set(q.x, q.y, q.z, q.w);
      if (p.age > p.ttl || (p.ttl < Infinity && t.y < -20)) this.removeProp(p);
    }
    this.canCheck -= dt;
    if (this.canCheck <= 0) {
      this.canCheck = 0.1;
      if (this.frozen && this.touched()) this.thaw();
      for (const c of this.cans) if (!c.down && (c.p1.y < c.home!.p.y - 0.12 || c.p1.distanceTo(c.home!.p) > 0.6)) {
        c.down = true;
        this.onCan?.(this.cansDown, this.cans.length);
      }
    }
  }

  /** Рядом с пирамидой что-то движется: ком, ящик, осколок. */
  touched: () => boolean = () => false;

  removeProp(p: Prop) {
    const i = this.props.indexOf(p);
    if (i < 0) return;
    this.props.splice(i, 1);
    world.removeRigidBody(p.body);
    this.scene.remove(p.obj);
  }

  update(dt: number, alpha: number, night: number, wind: THREE.Vector3) {
    this.wind.value.copy(wind);
    for (const p of this.props) {
      p.obj.position.lerpVectors(p.p0, p.p1, alpha);
      p.obj.quaternion.slerpQuaternions(p.q0, p.q1, alpha);
    }
    const t = snowUniforms.uTime.value;
    const fl = 0.8 + 0.13 * Math.sin(t * 11.3) + 0.1 * Math.sin(t * 17.7 + 1) + 0.07 * Math.sin(t * 29);
    const k = 0.22 + 0.78 * night;
    this.fireLight.intensity = 30 * fl * (0.35 + 0.65 * k);
    this.lights.forEach((l) => (l.intensity = 24 * k));
    this.lampMat.color.setRGB(1, 0.62, 0.26).multiplyScalar(1.3 + 3.4 * k);
    this.winMat.color.setRGB(1, 0.55, 0.2).multiplyScalar(0.75 + 1.9 * k);
    this.star.rotation.y = Math.sin(t * 0.4) * 0.5;
    (this.star.material as THREE.MeshStandardMaterial).emissiveIntensity = 0.7 + 2.6 * k;
    this.bulbT -= dt;
    if (this.bulbT <= 0) {
      this.bulbT = 0.06;
      const c = new THREE.Color();
      for (let i = 0; i < this.bulbBase.length; i++) {
        const b = 0.5 + 0.5 * Math.sin(t * 2.1 + (i % 5) * 1.256 + i * 0.05);
        this.bulbs.setColorAt(i, c.copy(this.bulbBase[i]).multiplyScalar(0.35 + b * b * (1.2 + 4.2 * k)));
      }
      this.bulbs.instanceColor!.needsUpdate = true;
    }
  }

  private meltT = 0;
  melt(dt: number) {
    this.meltT += dt;
    if (this.meltT < 0.5) return;
    this.field.melt(SPOTS.fire.x, SPOTS.fire.z, 2.4, 0.05 * this.meltT);
    this.meltT = 0;
  }
}
