import * as THREE from 'three';
import { BloomEffect, BrightnessContrastEffect, EffectComposer, EffectPass, HueSaturationEffect, RenderPass, SMAAEffect, ToneMappingEffect, ToneMappingMode, VignetteEffect } from 'postprocessing';
// @ts-expect-error у пакета нет типов
import { N8AOPostPass } from 'n8ao';

export type Quality = 'low' | 'mid' | 'high';

export class View {
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(72, 1, 0.05, 1500);
  quality: Quality = 'high';
  private composer: EffectComposer;
  private ao: { configuration: Record<string, unknown>; enabled: boolean; setQualityMode: (m: string) => void };
  private bloom: BloomEffect;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, stencil: false, depth: false, powerPreference: 'high-performance' });
    const r = this.renderer;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.toneMapping = THREE.NoToneMapping;
    r.getContext().getExtension('OES_texture_float_linear');
    this.composer = new EffectComposer(r, { frameBufferType: THREE.HalfFloatType });
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.ao = new N8AOPostPass(this.scene, this.camera, 1, 1);
    Object.assign(this.ao.configuration, { aoRadius: 0.9, distanceFalloff: 0.6, intensity: 2.1, gammaCorrection: false, halfRes: true });
    (this.ao.configuration.color as THREE.Color).set(0x1b3350);
    this.composer.addPass(this.ao as never);
    this.bloom = new BloomEffect({ luminanceThreshold: 1.25, luminanceSmoothing: 0.35, intensity: 0.75, mipmapBlur: true, radius: 0.72 });
    this.composer.addPass(new EffectPass(this.camera, this.bloom, new ToneMappingEffect({ mode: ToneMappingMode.AGX }), new HueSaturationEffect({ saturation: 0.16 }), new BrightnessContrastEffect({ contrast: 0.1 }), new VignetteEffect({ offset: 0.3, darkness: 0.38 })));
    this.composer.addPass(new EffectPass(this.camera, new SMAAEffect()));
    this.scene.add(this.camera);
    this.resize();
    addEventListener('resize', () => this.resize());
  }

  setQuality(q: Quality) {
    this.quality = q;
    this.ao.enabled = q !== 'low';
    this.ao.setQualityMode(q === 'high' ? 'Medium' : 'Performance');
    this.resize();
  }
  resize() {
    const dpr = Math.min(devicePixelRatio, this.quality === 'high' ? 1.75 : this.quality === 'mid' ? 1.25 : 0.85);
    this.renderer.setPixelRatio(dpr);
    this.composer.setSize(innerWidth, innerHeight);
    this.camera.aspect = innerWidth / innerHeight;
    this.camera.updateProjectionMatrix();
  }
  /** Множитель «метры → пиксели» для точечных частиц. */
  get px() {
    return (this.renderer.domElement.height / 2) * this.camera.projectionMatrix.elements[5] * 2;
  }
  render(dt: number) {
    this.composer.render(dt);
  }
}
