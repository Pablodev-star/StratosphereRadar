// Engine: renderer, scene graph, pipeline, frame loop and the shared frame state.
import * as THREE from 'three';
import { Pipeline } from '../render/pipeline.js';
import { Globe, terrainShared } from '../globe/globe.js';
import { Sky } from '../sky/sky.js';
import { CameraController } from './cameraController.js';
import { clock } from './clock.js';
import { moonPhase } from './astro.js';
import { ecefToGeodetic } from './geo.js';

export class Engine {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    const mobile = matchMedia('(pointer: coarse)').matches || Math.min(screen.width, screen.height) < 700;
    this.mobile = mobile;
    this.quality = opts.quality ?? (mobile ? 0 : 1);
    this.renderer = new THREE.WebGLRenderer({
      canvas, antialias: false, alpha: false, powerPreference: 'high-performance',
      reversedDepthBuffer: true, logarithmicDepthBuffer: true, preserveDrawingBuffer: !!opts.preserveDrawingBuffer,
    });
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.autoClear = false;
    this.pixelRatio = Math.min(window.devicePixelRatio || 1, mobile ? 1.5 : 2) * (opts.resScale ?? 1);
    this.scene = new THREE.Scene();
    this.scene.matrixWorldAutoUpdate = true;
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.5, 1e12);
    this.pipeline = new Pipeline(this.renderer, { quality: this.quality + 1 });
    terrainShared.uTransLUT.value = this.pipeline.transLUT.texture;
    terrainShared.uMsLUT.value = this.pipeline.msLUT.texture;
    this.globe = new Globe(this.scene, { lodFactor: mobile ? 1.5 : 1.0, imagery: opts.imagery ?? 's2' });
    this.sky = new Sky(this.scene);
    this.controls = new CameraController(this.camera, canvas, this.globe);
    this.systems = [];
    this.frame = {
      dt: 0, time: 0, ms: Date.now(), sunDir: this.sky.sunDir, moonDir: this.sky.moonDir, sunI: 20, moonI: 0,
      fogBeta: 2e-5, bloomBoost: 1, camGeo: { lat: 0, lon: 0, h: 0 }, engine: this,
    };
    this.fps = 60; this._last = performance.now();
    this.resize();
    window.addEventListener('resize', () => this.resize());
    this.running = true;
    this.renderer.setAnimationLoop(() => this.tick());
  }

  add(system) { this.systems.push(system); system.init?.(this); return system; }

  resize() {
    const w = this.canvas.clientWidth || window.innerWidth, h = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
    this.pipeline.setSize(w, h, this.pixelRatio);
    this.viewH = h * this.pixelRatio;
  }

  tick() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this._last) / 1000); this._last = now;
    this.fps = this.fps * 0.95 + (1 / Math.max(dt, 1e-3)) * 0.05;
    const f = this.frame;
    f.dt = dt; f.time += dt; f.ms = clock.now;

    this.controls.update(dt);
    this.sky.update(f.ms, this.camera);
    ecefToGeodetic(this.camera.position, f.camGeo);
    f.moonI = 20 * 4e-5 * moonPhase(f.ms) * 2; // ~8x the physical full-moon illuminance (0.25 lx): a hint of the eye's night adaptation
    terrainShared.uSunDir.value.copy(f.sunDir);
    terrainShared.uSunI.value = f.sunI;
    terrainShared.uMoonDir.value.copy(f.moonDir);
    terrainShared.uMoonI.value = f.moonI;
    terrainShared.uTime.value = f.time;

    for (const s of this.systems) s.update?.(f, this);
    this.globe.update(this.camera, this.viewH);
    for (const s of this.systems) s.lateUpdate?.(f, this);
    this.pipeline.render(this.scene, this.camera, f);
    for (const s of this.systems) s.overlay?.(f, this);
  }
}
