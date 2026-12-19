// Application: wires the engine with the live systems (traffic, airports, weather, city) and the UI.
import * as THREE from 'three';
import { Overlay } from './render/iconLayer.js';
import { lightUniforms } from './render/lightField.js';
import { viewToWorld } from './render/litMaterial.js';
import { TrafficSystem } from './traffic/trafficSystem.js';
import { AirportSystem } from './airports/airportSystem.js';
import { UI } from './ui/ui.js';
import { WeatherSystem } from './weather/weatherSystem.js';
import { CitySystem } from './city/citySystem.js';
import { DEG } from './core/geo.js';

const DEFAULT_LAYERS = {
  traffic: true, models: true, jetblast: false, airports: true, buildings: true, nightlights: true, cars: true, trees: true,
  stars: true, labels: true, clouds: true, rain: true, lightning: true, aurora: true, precip: false, temperature: false, wind: false,
};

class Layers {
  constructor() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('sr.layers') || '{}'); } catch { }
    this.v = { ...DEFAULT_LAYERS, ...saved };
    this.listeners = new Set();
  }
  get(k) { return !!this.v[k]; }
  set(k, val) { this.v[k] = val; localStorage.setItem('sr.layers', JSON.stringify(this.v)); for (const f of this.listeners) f(k, val); }
  on(f) { this.listeners.add(f); }
}

// Keeps the shared per-frame uniforms (light points, lit materials) and the 2D overlay in sync.
class FrameSync {
  constructor(app) { this.app = app; }
  lateUpdate(f, engine) {
    const cam = engine.camera, r = engine.renderer;
    // followed aircraft moved this frame: re-anchor the camera on its final position (no 1-frame lag)
    if (engine.controls.mode === 'follow') { engine.controls.update(0); cam.updateMatrixWorld(); }
    const size = r.getDrawingBufferSize(new THREE.Vector2());
    lightUniforms.uInvRes.value.set(2 / size.x, 2 / size.y);
    lightUniforms.uPxScale.value = size.y / (2 * Math.tan(cam.fov * DEG / 2));
    lightUniforms.uTime.value = f.time;
    lightUniforms.uHalo.value = Math.min(4, (f.fogBeta || 2e-5) * 4000);
    viewToWorld.value.setFromMatrix4(cam.matrixWorld);
  }
  overlay(f, engine) { this.app.overlay.render(engine.renderer); }
}

export class App {
  constructor(engine) {
    this.engine = engine;
    this.startTime = Date.now();
    this.layers = new Layers();
    this.units = localStorage.getItem('sr.units') || 'ft';
    this.quality = engine.quality;
    this.overlay = new Overlay();
    const resize = () => this.overlay.resize(engine.canvas.clientWidth || innerWidth, engine.canvas.clientHeight || innerHeight);
    resize(); addEventListener('resize', resize);

    this.traffic = engine.add(new TrafficSystem(this));
    this.airports = engine.add(new AirportSystem(this));
    this.weather = engine.add(new WeatherSystem(this));
    this.city = engine.add(new CitySystem(this));
    engine.add(new FrameSync(this));
    this.airports.db.ready.then(() => this.ui?.search());
    this.ui = new UI(this);
    this.layers.on((k, v) => this.applyLayer(k, v));
    for (const k of Object.keys(this.layers.v)) this.applyLayer(k, this.layers.get(k));
  }

  applyLayer(k, v) {
    const t = this.traffic, e = this.engine;
    switch (k) {
      case 'traffic': t.showIcons = v; t.group.visible = v; t.lights.mesh.visible = v; t.feed.enabled = v; break;
      case 'models': t.model3DRange = v ? 28000 : 0; break;
      case 'jetblast': t.jetblast.enabled = v; break;
      case 'airports': this.airports.icons.mesh.visible = v; this.airports.group.visible = v; this.airports.autoBuild = v; break;
      case 'labels': t.labelRoot.style.display = v ? '' : 'none'; break;
      case 'stars': for (const o of [e.sky.stars, e.sky.mw, e.sky.mwHi]) if (o) o.visible = v; break;
    }
    for (const s of e.systems) s.setLayer?.(k, v);
  }

  setQuality(q) {
    this.quality = q; localStorage.setItem('sr.quality', q);
    const e = this.engine;
    e.quality = q;
    e.pipeline.quality = q + 1;
    e.pixelRatio = Math.min(devicePixelRatio || 1, q >= 3 ? 2.5 : q === 2 ? 2 : q === 1 ? 1.5 : 1);
    e.globe.lodFactor = [1.8, 1.2, 1.0, 0.8][q];
    this.weather?.clouds?.setQuality(q);
    e.resize();
  }
}
