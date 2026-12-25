import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { damp, noise3 } from '../core/util';
import { lumpGeometry } from '../snow/fx';
import { makeSnowMaterial } from '../snow/material';
import { M } from '../world/materials';
import { knit } from './decor';

export type Pose = 'idle' | 'hold' | 'pack' | 'charge' | 'throw' | 'scoop' | 'push' | 'carry' | 'sculpt' | 'shovel' | 'item' | 'hidden';
interface HandPose { p: [number, number, number]; r: [number, number, number] }

// правая рука; левая зеркалится, если не задана отдельно
const POSES: Record<Pose, { R: HandPose; L?: HandPose }> = {
  idle: { R: { p: [0.3, -0.36, -0.46], r: [-0.35, 0.35, -0.2] } },
  hold: { R: { p: [0.2, -0.3, -0.46], r: [-1.05, 2.7, 0.1] }, L: { p: [-0.29, -0.38, -0.46], r: [-0.35, -0.35, 0.2] } },
  pack: { R: { p: [0.075, -0.22, -0.44], r: [-0.75, 1.35, 0] }, L: { p: [-0.075, -0.22, -0.44], r: [-0.75, -1.35, 0] } },
  charge: { R: { p: [0.33, -0.13, -0.44], r: [0.3, 0.3, -0.35] }, L: { p: [-0.22, -0.24, -0.56], r: [-0.75, -0.2, 0.25] } },
  throw: { R: { p: [0.05, -0.2, -0.72], r: [-1.25, 0.35, 0.1] }, L: { p: [-0.32, -0.4, -0.38], r: [-0.5, -0.3, 0.2] } },
  scoop: { R: { p: [0.1, -0.4, -0.5], r: [-1.45, 2.3, 0] }, L: { p: [-0.1, -0.4, -0.5], r: [-1.45, -2.3, 0] } },
  push: { R: { p: [0.2, -0.25, -0.58], r: [-0.42, 0.1, -0.1] } },
  carry: { R: { p: [0.33, -0.36, -0.52], r: [-0.95, 1.25, 0] } },
  sculpt: { R: { p: [0.17, -0.22, -0.54], r: [-0.55, 0.2, 0.05] }, L: { p: [-0.25, -0.3, -0.5], r: [-0.6, -0.2, -0.05] } },
  shovel: { R: { p: [0.25, -0.27, -0.36], r: [-0.5, 0.9, 1.0] }, L: { p: [0.07, -0.34, -0.72], r: [-0.75, -0.9, -0.8] } },
  item: { R: { p: [0.2, -0.27, -0.48], r: [-0.8, 2.75, 0] }, L: { p: [-0.3, -0.4, -0.46], r: [-0.35, -0.35, 0.2] } },
  hidden: { R: { p: [0.35, -0.8, -0.3], r: [0, 0, 0] } },
};

const QT = new THREE.Quaternion(), EU = new THREE.Euler();

/** Варежки с отдельным большим пальцем, манжетой и опушкой. */
function mitten(mat: THREE.Material) {
  const g = new THREE.Group();
  const shape = (rx: number, ry: number, rz: number, x: number, y: number, z: number, rot = 0) => {
    const s = new THREE.SphereGeometry(1, 28, 20), p = s.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const f = 1 + 0.03 * noise3(p.getX(i) * 3, p.getY(i) * 3, p.getZ(i) * 3 + x * 9);
      p.setXYZ(i, p.getX(i) * f, p.getY(i) * f, p.getZ(i) * f);
    }
    s.scale(rx, ry, rz).rotateZ(rot).translate(x, y, z);
    return s;
  };
  // пальцы смотрят по +Y, ладонь — к −Z
  const geo = mergeGeometries([shape(0.055, 0.088, 0.036, 0, 0.055, 0), shape(0.049, 0.05, 0.038, 0, -0.005, 0.002), shape(0.021, 0.05, 0.022, -0.056, 0.03, -0.004, 0.55)]);
  g.add(new THREE.Mesh(geo, mat));
  const cuff = new THREE.CylinderGeometry(0.046, 0.05, 0.1, 24, 3).translate(0, -0.075, 0);
  g.add(new THREE.Mesh(cuff, mat));
  const fluff = new THREE.TorusGeometry(0.05, 0.02, 10, 34).rotateX(Math.PI / 2), p = fluff.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const f = 1 + 0.16 * noise3(p.getX(i) * 60, p.getY(i) * 60, p.getZ(i) * 60);
    p.setXYZ(i, p.getX(i) * f, p.getY(i) * f, p.getZ(i) * f);
  }
  fluff.computeVertexNormals();
  g.add(new THREE.Mesh(fluff.translate(0, -0.12, 0), M.white));
  // рукав куртки
  const sl = new THREE.CylinderGeometry(0.055, 0.085, 0.42, 20, 6), sp = sl.attributes.position;
  for (let i = 0; i < sp.count; i++) {
    const y = sp.getY(i), f = 1 + 0.07 * Math.sin(y * 42);
    sp.setXYZ(i, sp.getX(i) * f, y, sp.getZ(i) * f);
  }
  sl.computeVertexNormals();
  g.add(new THREE.Mesh(sl.translate(0, -0.34, 0), new THREE.MeshStandardMaterial({ color: 0x1d3b63, roughness: 0.75 })));
  return g;
}

function shovelMesh() {
  const g = new THREE.Group();
  const h = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.015, 1.15, 10), M.plank);
  const grip = new THREE.Mesh(new THREE.TorusGeometry(0.05, 0.012, 8, 20, Math.PI), M.iron);
  grip.position.y = -0.62;
  const bl = new THREE.PlaneGeometry(0.29, 0.34, 12, 12), p = bl.attributes.position;
  for (let i = 0; i < p.count; i++) p.setZ(i, 0.55 * p.getX(i) ** 2 + (p.getY(i) > 0.11 ? (p.getY(i) - 0.11) * 0.3 : 0));
  bl.computeVertexNormals();
  const blade = new THREE.Mesh(bl, new THREE.MeshStandardMaterial({ color: 0xc0392f, roughness: 0.42, metalness: 0.2, side: THREE.DoubleSide }));
  blade.position.set(0, 0.7, -0.012);
  const load = new THREE.Mesh(lumpGeometry(4, 0.3, 3), makeSnowMaterial({ mode: 'object', pack: 0.3 }));
  load.position.set(0, 0.71, 0.05);
  g.add(h, grip, blade, load);
  return { g, load };
}

export class Hands {
  root = new THREE.Group();
  pose: Pose = 'idle';
  private R: THREE.Group;
  private L: THREE.Group;
  ball: THREE.Mesh;
  private ballScale = 0;
  private shovel = shovelMesh();
  private item: THREE.Object3D | null = null;
  private itemId = '';
  private kick = 0;
  private swayX = 0;
  private swayY = 0;
  private rate = 14;
  private t = 0;
  digT = 0;
  shovelLoad = 0;

  constructor(cam: THREE.Camera) {
    const mat = knit(0xb5232e, 0xf1ece0, 12);
    this.R = mitten(mat);
    this.L = mitten(mat);
    this.L.children.forEach((c) => c.scale.set(-1, 1, 1));
    // зеркальная геометрия выворачивает нормали — рисуем обе стороны
    this.L.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) m.geometry = mirror(m.geometry), m.scale.set(1, 1, 1);
    });
    this.ball = new THREE.Mesh(lumpGeometry(5, 0.12, 1.4), makeSnowMaterial({ mode: 'object', pack: 0.4 }));
    this.root.add(this.R, this.L, this.ball, this.shovel.g);
    this.root.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.receiveShadow = true; o.frustumCulled = false; } });
    cam.add(this.root);
    this.shovel.g.visible = false;
  }

  setItem(id: string, build: (() => THREE.Object3D) | null) {
    if (id === this.itemId) return;
    this.itemId = id;
    if (this.item) this.root.remove(this.item);
    this.item = build ? build() : null;
    if (this.item) {
      this.item.traverse((o) => { o.frustumCulled = false; });
      this.root.add(this.item);
    }
  }
  punch(k = 1) {
    this.kick = k;
  }

  update(dt: number, o: { ballR: number; stride: number; speed: number; lookX: number; lookY: number; charge: number; ready: boolean }) {
    this.t += dt;
    const P = POSES[this.pose];
    const fast = this.pose === 'throw' ? 30 : this.pose === 'charge' ? 11 : 13;
    this.rate = damp(this.rate, fast, 20, dt);
    this.kick = damp(this.kick, 0, 9, dt);
    this.swayX = damp(this.swayX, Math.max(-0.05, Math.min(0.05, o.lookX * 0.35)), 9, dt);
    this.swayY = damp(this.swayY, Math.max(-0.05, Math.min(0.05, o.lookY * 0.35)), 9, dt);
    const bob = Math.min(1, o.speed / 3);
    const apply = (h: THREE.Group, src: HandPose, mirror: number, ph: number) => {
      let [x, y, z] = src.p, [rx, ry, rz] = src.r;
      if (mirror < 0) { x = -x; ry = -ry; rz = -rz; }
      const side = x >= 0 ? 1 : -1;
      x += Math.cos(o.stride + ph) * 0.008 * bob - this.swayX;
      y += Math.sin(this.t * 1.6 + ph) * 0.003 - Math.abs(Math.sin(o.stride + ph)) * 0.016 * bob + this.swayY;
      if (this.pose === 'pack') {
        const s = Math.sin(this.t * 13);
        x += side * (0.012 + 0.012 * s);
        ry += s * 0.1 * side;
        rx += Math.cos(this.t * 6.5) * 0.22 * side;
      }
      if (this.pose === 'charge') { z += o.charge * 0.07; y += o.charge * 0.05; rx += o.charge * 0.3; x += Math.sin(this.t * 38) * 0.0022 * o.charge; }
      if (this.pose === 'sculpt') { x += Math.cos(this.t * 9 + ph) * 0.02 * this.kick; y += Math.sin(this.t * 9 + ph) * 0.02 * this.kick; z -= 0.07 * this.kick; }
      if (this.pose === 'item') z -= this.kick * 0.2;
      if (this.pose === 'push') { z += Math.sin(o.stride + ph) * 0.02 * bob; }
      if (this.pose === 'shovel') { y -= this.digT * 0.16; z -= this.digT * 0.16; rx -= this.digT * 0.55; }
      const k = 1 - Math.exp(-this.rate * dt);
      h.position.x += (x - h.position.x) * k;
      h.position.y += (y - h.position.y) * k;
      h.position.z += (z - h.position.z) * k;
      h.quaternion.slerp(QT.setFromEuler(EU.set(rx, ry, rz)), k);
    };
    apply(this.R, P.R, 1, 0);
    apply(this.L, P.L ?? P.R, P.L ? 1 : -1, Math.PI);

    // снежок лежит в ладони (или между ладонями, когда лепим)
    this.ballScale = damp(this.ballScale, o.ballR, 18, dt);
    this.ball.visible = this.ballScale > 0.006 && (this.pose === 'hold' || this.pose === 'pack' || this.pose === 'charge' || this.pose === 'scoop');
    if (this.ball.visible) {
      const c = new THREE.Vector3(-0.004, 0.06, -0.034 - this.ballScale * 0.82).applyEuler(this.R.rotation).add(this.R.position);
      if (this.pose === 'pack' || this.pose === 'scoop') c.lerp(new THREE.Vector3().addVectors(this.R.position, this.L.position).multiplyScalar(0.5).add(new THREE.Vector3(0, 0.05, -0.01)), 0.92);
      this.ball.position.lerp(c, this.ballScale < 0.02 ? 1 : 1 - Math.exp(-40 * dt));
      this.ball.scale.setScalar(this.ballScale);
      if (this.pose === 'pack') this.ball.rotation.set(this.t * 1.3, this.t * 0.9, this.t * 0.6);
    }

    const sh = this.shovel.g;
    sh.visible = this.pose === 'shovel';
    if (sh.visible) {
      const a = this.R.position, b = this.L.position;
      sh.position.copy(b);
      sh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3().subVectors(b, a).normalize());
      sh.rotateY(0.25);
      this.shovel.load.visible = this.shovelLoad > 0.05;
      const s = Math.cbrt(this.shovelLoad / 9);
      this.shovel.load.scale.set(0.145 * s, 0.17 * s, 0.10 * s);
    }
    if (this.item) {
      this.item.visible = this.pose === 'item' && o.ready;
      this.item.position.set(0.0, 0.075, -0.05).applyEuler(this.R.rotation).add(this.R.position);
      this.item.rotation.set(0.35, 0.4, -0.25);
      this.item.scale.setScalar(0.5);
    }
  }
}

function mirror(g: THREE.BufferGeometry) {
  const m = g.clone().scale(-1, 1, 1);
  const ix = m.index!;
  for (let i = 0; i < ix.count; i += 3) {
    const a = ix.getX(i);
    ix.setX(i, ix.getX(i + 1));
    ix.setX(i + 1, a);
  }
  m.computeVertexNormals();
  return m;
}
