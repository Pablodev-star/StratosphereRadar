// Weather system: real-time GFS clouds/rain/convection, METAR-local layers, lightning where the model
// has deep convection, rain/snow around the camera, aurora from NOAA SWPC OVATION, tropical cyclones
// from NOAA NHC, map overlays (temperature, precipitation), wind particles, fog and QNH.
import * as THREE from 'three';
import { WeatherData } from './weatherData.js';
import { CloudRenderer, SHAPE_PERIOD, DETAIL_PERIOD, LARGE_PERIOD } from './cloudRenderer.js';
import { buildCloudNoise } from './noise3d.js';
import { terrainShared } from '../globe/terrainMaterial.js';
import { geodeticToEcef, enuMatrix, DEG, FT, haversine, destination } from '../core/geo.js';
import { clock } from '../core/clock.js';
import { apiFetch } from '../core/net.js';
import { projectPoint } from '../render/iconLayer.js';

const MAG_POLE = [80.8, -72.8]; // IGRF-14 geomagnetic north pole (2025)
const tmpV = new THREE.Vector3(), tmpV2 = new THREE.Vector3();

function mod3(v, p, out) { out.set(((v.x % p) + p) % p, ((v.y % p) + p) % p, ((v.z % p) + p) % p); return out; }

// colour maps
function tempColor(t) {
  const st = [[-40, [145, 0, 160]], [-25, [70, 30, 210]], [-10, [40, 120, 240]], [0, [90, 200, 240]], [8, [80, 210, 120]], [16, [230, 230, 80]], [24, [250, 160, 40]], [32, [230, 60, 40]], [42, [140, 0, 30]]];
  if (t <= st[0][0]) return st[0][1];
  for (let i = 1; i < st.length; i++) if (t < st[i][0]) { const [a, c0] = st[i - 1], [b, c1] = st[i], k = (t - a) / (b - a); return c0.map((v, j) => v + (c1[j] - v) * k); }
  return st[st.length - 1][1];
}
function precipColor(mm) {
  if (mm < 0.1) return null;
  const st = [[0.1, [90, 170, 255, 110]], [1, [40, 210, 120, 180]], [4, [245, 230, 40, 210]], [10, [250, 130, 20, 230]], [25, [230, 30, 40, 240]], [60, [200, 40, 220, 250]]];
  for (let i = 1; i < st.length; i++) if (mm < st[i][0]) { const [a, c0] = st[i - 1], [b, c1] = st[i], k = (mm - a) / (b - a); return c0.map((v, j) => v + (c1[j] - v) * k); }
  return st[st.length - 1][1];
}
export const LEGENDS = {
  temperature: { title: 'Temperatura a 2 m (°C)', stops: [-40, -25, -10, 0, 8, 16, 24, 32, 42].map(t => [t, `rgb(${tempColor(t).map(Math.round)})`]) },
  precip: { title: 'Precipitación (mm/h)', stops: [0.1, 1, 4, 10, 25, 60].map(t => [t, `rgba(${precipColor(t + 1e-6).slice(0, 3).map(Math.round)},1)`]) },
  wind: { title: 'Viento a 10 m (km/h)', stops: [[0, '#3b6fd8'], [20, '#30c8d8'], [40, '#5be37a'], [60, '#f2e64a'], [90, '#f08a2a'], [130, '#e0303a']] },
};
function windColor(ms) {
  const k = ms * 3.6, st = LEGENDS.wind.stops.map(([v, c]) => [v, new THREE.Color(c)]);
  for (let i = 1; i < st.length; i++) if (k < st[i][0]) { const [a, c0] = st[i - 1], [b, c1] = st[i]; return c0.clone().lerp(c1, (k - a) / (b - a)); }
  return st[st.length - 1][1];
}

// ------------------------------------------------------------------ lightning bolt geometry
function boltSegments(len, rnd) {
  const segs = [];
  const branch = (x, y, z, dx, dy, dz, L, depth) => {
    let px = x, py = y, pz = z;
    const n = Math.max(4, Math.round(L / 60));
    for (let i = 0; i < n; i++) {
      const s = L / n;
      const nx = px + (dx + (rnd() - 0.5) * 0.9) * s, ny = py + (dy + (rnd() - 0.5) * 0.9) * s, nz = pz + dz * s * (0.7 + rnd() * 0.6);
      segs.push(px, py, pz, nx, ny, nz, depth);
      if (depth < 3 && rnd() < 0.12 - depth * 0.03) branch(nx, ny, nz, dx + (rnd() - 0.5) * 1.6, dy + (rnd() - 0.5) * 1.6, dz * 0.7, L * (0.15 + rnd() * 0.25), depth + 1);
      px = nx; py = ny; pz = nz;
    }
  };
  branch(0, 0, 0, 0, 0, -1, len, 0);
  return segs;
}

const BOLT_MAT = () => new THREE.ShaderMaterial({
  uniforms: { uI: { value: 0 } },
  vertexShader: `#include <common>
#include <logdepthbuf_pars_vertex>
attribute float depth; varying float vD;
void main(){ vD = depth; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
#include <logdepthbuf_vertex>
}`,
  fragmentShader: `#include <common>
#include <logdepthbuf_pars_fragment>
uniform float uI; varying float vD;
void main(){
#include <logdepthbuf_fragment>
gl_FragColor = vec4(vec3(0.8, 0.85, 1.0) * uI * pow(0.35, vD), 1.0); }`,
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
});

// ------------------------------------------------------------------ precipitation around the camera
const PRECIP_VERT = `#include <common>
#include <logdepthbuf_pars_vertex>
attribute vec3 seed; attribute float end;
uniform float uTime, uBox, uFall, uLen; uniform vec3 uOff, uWind; uniform float uSnow;
varying float vA;
void main(){
  vec3 p = seed * uBox;
  p += uWind * uTime; p.z -= uFall * uTime;
  if (uSnow > 0.5) { p.x += sin(uTime * 1.3 + seed.y * 40.0) * 0.6; p.y += cos(uTime * 1.1 + seed.x * 40.0) * 0.6; }
  p = mod(p - uOff, uBox) - uBox * 0.5;
  vec3 v = normalize(vec3(uWind.xy, -uFall));
  p += v * uLen * end;
  vA = 1.0 - smoothstep(uBox * 0.25, uBox * 0.5, length(p));
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
#include <logdepthbuf_vertex>
}`;
const PRECIP_FRAG = `#include <common>
#include <logdepthbuf_pars_fragment>
uniform vec3 uCol; varying float vA;
void main(){
#include <logdepthbuf_fragment>
gl_FragColor = vec4(uCol * vA, 1.0); }`;

export class WeatherSystem {
  constructor(app) {
    this.app = app;
    this.on = { clouds: true, rain: true, lightning: true, aurora: true, precip: false, temperature: false, wind: false };
    this.flashes = [];
    this.windDisp = new THREE.Vector3();
    this.cyclones = [];
    this.kp = null; this.auroraTime = null;
    this.status = { text: '' };
  }
  init(engine) {
    this.engine = engine;
    const q = engine.quality;
    this.data = new WeatherData(q === 0 ? '1p00' : q >= 3 ? '0p25' : '0p50');
    this.noise = buildCloudNoise(engine.renderer, q);
    this.clouds = new CloudRenderer(engine.renderer, engine.pipeline, this.noise, q);
    engine.pipeline.cloudRenderer = this.clouds;
    this.clouds.setSize(engine.pipeline.width, engine.pipeline.height);
    // magnetic frame
    const pole = geodeticToEcef(MAG_POLE[0], MAG_POLE[1], 0).normalize();
    const Z = new THREE.Vector3(0, 0, 1);
    const E = new THREE.Vector3().crossVectors(Z, pole).normalize(), N = new THREE.Vector3().crossVectors(pole, E).normalize();
    const cu = this.clouds.uniforms;
    cu.uMagPole.value.copy(pole); cu.uMagE.value.copy(E); cu.uMagN.value.copy(N);
    // lightning
    this.boltGroup = new THREE.Group(); this.boltGroup.name = 'lightning'; engine.scene.add(this.boltGroup);
    // precipitation particles
    this.buildPrecip();
    // overlay & shadow textures (terrain equirect convention: row 0 = 90°S, col 0 = 180°W)
    this.ovW = 720; this.ovH = 361;
    this.overlayData = new Uint8Array(this.ovW * this.ovH * 4);
    this.overlayTex = new THREE.DataTexture(this.overlayData, this.ovW, this.ovH, THREE.RGBAFormat);
    this.overlayTex.minFilter = this.overlayTex.magFilter = THREE.LinearFilter; this.overlayTex.wrapS = THREE.RepeatWrapping;
    this.shadowData = new Uint8Array(360 * 181 * 4);
    this.shadowTex = new THREE.DataTexture(this.shadowData, 360, 181, THREE.RGBAFormat);
    this.shadowTex.minFilter = this.shadowTex.magFilter = THREE.LinearFilter; this.shadowTex.wrapS = THREE.RepeatWrapping;
    terrainShared.uCloudCov.value = this.shadowTex;
    terrainShared.uOverlay.value = this.overlayTex;
    // aurora texture (OVATION 1° grid)
    this.auroraData = new Uint8Array(360 * 181 * 4);
    this.auroraTex = new THREE.DataTexture(this.auroraData, 360, 181, THREE.RGBAFormat);
    this.auroraTex.minFilter = this.auroraTex.magFilter = THREE.LinearFilter; this.auroraTex.wrapS = THREE.RepeatWrapping;
    cu.uAurora.value = this.auroraTex;
    // wind particles (drawn after tone mapping, like a map layer)
    this.windScene = new THREE.Scene();
    this.data.on(() => { this.dirtyMaps = true; });
    this.cycloneRoot = document.createElement('div'); this.cycloneRoot.className = 'labels'; document.body.appendChild(this.cycloneRoot);
    this.fetchAurora(); this.fetchCyclones();
    setInterval(() => this.fetchAurora(), 10 * 60e3);
    setInterval(() => this.fetchCyclones(), 30 * 60e3);
  }

  setLayer(k, v) {
    if (!(k in this.on)) return;
    this.on[k] = v;
    const cu = this.clouds?.uniforms; if (!cu) return;
    if (k === 'clouds') { cu.uCloudsOn.value = v ? 1 : 0; terrainShared.uCloudShadowOn.value = v && this.data.ready ? 1 : 0; }
    if (k === 'rain') cu.uRainOn.value = v ? 1 : 0;
    if (k === 'aurora') cu.uAuroraOn.value = v && this.auroraTime ? 1 : 0;
    if (k === 'temperature' && v) { this.on.precip = false; this.app.layers.v.precip = false; }
    if (k === 'precip' && v) { this.on.temperature = false; this.app.layers.v.temperature = false; }
    if (k === 'wind' && !v && this.wind) this.wind.mesh.visible = false;
    this.dirtyMaps = true;
  }

  qnhAt(lat, lon) { const v = this.data.sample(5, 2, lat, lon); return v > 850 && v < 1090 ? v : null; }
  windAt(lat, lon, layer = 3, ch = 0) { return [this.data.sample(layer, ch, lat, lon) ?? 0, this.data.sample(layer, ch + 1, lat, lon) ?? 0]; }
  at(lat, lon) {
    const d = this.data; if (!d.ready) return null;
    const s = (l, c) => d.sample(l, c, lat, lon);
    return {
      low: s(0, 0), mid: s(0, 1), high: s(0, 2), conv: s(0, 3), convBase: s(1, 0), convTop: s(1, 1), cape: s(1, 2), refc: s(1, 3),
      precip: s(2, 0), convPrecip: s(2, 1), t2m: s(2, 2), freezing: s(2, 3), u10: s(3, 0), v10: s(3, 1), lowBase: s(5, 0), vis: s(5, 1), mslp: s(5, 2), ceiling: s(5, 3),
    };
  }

  // ---------------------------------------------------------------- external feeds
  async fetchAurora() {
    try {
      const r = await apiFetch('https://services.swpc.noaa.gov/json/ovation_aurora_latest.json');
      const j = await r.json();
      const A = this.auroraData; A.fill(0);
      for (const [lon, lat, v] of j.coordinates) {
        const i = Math.round(((lon + 180) % 360 + 360) % 360), jj = Math.round(lat + 90);
        const k = (jj * 360 + i) * 4;
        A[k] = Math.min(255, v * 5); A[k + 3] = 255;
      }
      this.auroraTex.needsUpdate = true;
      this.auroraTime = j['Observation Time'] || j['Forecast Time'];
      if (this.on.aurora) this.clouds.uniforms.uAuroraOn.value = 1;
    } catch (e) { this.status.aurora = 'sin datos'; }
    try {
      const r = await apiFetch('https://services.swpc.noaa.gov/json/planetary_k_index_1m.json');
      const j = await r.json(); const last = j[j.length - 1];
      this.kp = last.estimated_kp ?? last.kp_index; this.clouds.uniforms.uKp.value = this.kp;
    } catch { }
  }
  async fetchCyclones() {
    try {
      const r = await apiFetch('https://www.nhc.noaa.gov/CurrentStorms.json');
      const j = await r.json();
      this.cyclones = (j.activeStorms || []).map(s => ({ name: s.name, cls: s.classification, kt: +s.intensity, hpa: +s.pressure, lat: +s.latitudeNumeric, lon: +s.longitudeNumeric, dir: s.movementDir, spd: s.movementSpeed, id: s.id }));
    } catch { this.cyclones = []; }
  }

  // ---------------------------------------------------------------- per frame
  update(f, engine) {
    const d = this.data, cu = this.clouds.uniforms, cam = engine.camera, c = engine.controls;
    const changed = d.update(f.ms);
    if (d.ready) {
      cu.uCovA.value = d.A.tex3; cu.uCovB.value = d.B.tex3; cu.uWxA.value = d.A.texArr; cu.uWxB.value = d.B.texArr;
      cu.uTL.value = d.t; cu.uHasWx.value = 1; cu.uGridN.value.set(d.A.ni, d.A.nj);
      if (changed) { this.dirtyMaps = true; terrainShared.uCloudShadowOn.value = this.on.clouds ? 1 : 0; }
    }
    const tgt = c.mode === 'free' ? f.camGeo : c.target;
    // wind drift of the cloud noise (850 hPa wind at the view centre), in ECEF metres
    const simDt = f.dt * Math.min(clock.rate, 600);
    if (d.ready) {
      const [u, v] = this.windAt(tgt.lat, tgt.lon, 3, 2);
      const enu = enuMatrix(tgt.lat, tgt.lon);
      const e = new THREE.Vector3().setFromMatrixColumn(enu, 0), n = new THREE.Vector3().setFromMatrixColumn(enu, 1);
      this.windDisp.addScaledVector(e, -u * simDt).addScaledVector(n, -v * simDt);
      this.windUV = [u, v];
    }
    tmpV.copy(cam.position).add(this.windDisp);
    mod3(tmpV, SHAPE_PERIOD, cu.uShapeOff.value);
    mod3(tmpV, DETAIL_PERIOD, cu.uDetailOff.value);
    mod3(tmpV, LARGE_PERIOD, cu.uLargeOff.value);
    mod3(tmpV2.copy(cam.position).addScaledVector(this.windDisp, 0.6), SHAPE_PERIOD * 0.6, cu.uRainOff.value);
    // METAR-local cloud layers from the nearest loaded airport
    this.applyMetar(tgt, cu);
    // fog from real visibility (METAR near airports, GFS elsewhere)
    let vis = d.ready ? d.sample(5, 1, f.camGeo.lat, f.camGeo.lon) : null;
    if (this.metarVis != null) vis = this.metarVis;
    const beta = vis ? THREE.MathUtils.clamp(3.912 / Math.max(vis, 50) - 3.912 / 60000, 2e-5, 0.03) : 2e-5;
    f.fogBeta += (beta - f.fogBeta) * Math.min(1, f.dt * 0.5);
    f.bloomBoost = 1 + Math.min(4, f.fogBeta * 2500);
    if (this.dirtyMaps && d.ready && (!this.lastMaps || performance.now() - this.lastMaps > 1500)) { this.updateMaps(); this.dirtyMaps = false; this.lastMaps = performance.now(); }
    if (d.ready && performance.now() - (this.lastMapsT || 0) > 60e3) { this.dirtyMaps = true; this.lastMapsT = performance.now(); }
    this.updateLightning(f, tgt, c.range);
    this.updatePrecip(f);
    this.updateWind(f);
    this.status.text = d.status.cycle ? `GFS ${d.status.cycle}${d.status.loading ? ' · cargando' : ''}` : (d.status.error ? 'GFS: ' + d.status.error : 'GFS: buscando');
  }

  applyMetar(tgt, cu) {
    let best = null;
    // METARs describe "now": only blend them in when the simulated time is (close to) live
    if (Math.abs(clock.now - Date.now()) > 2 * 3600e3) { cu.uStation.value.w = 0; cu.uMetarCount.value = 0; this.metarVis = null; return; }
    for (const s of this.app.airports?.scenes.values() || []) {
      const m = s.metar?.parsed; if (!m) continue;
      const dd = haversine(tgt.lat, tgt.lon, s.ap.lat, s.ap.lon);
      if (dd < 60000 && (!best || dd < best.dd)) best = { s, m, dd };
    }
    this.metarVis = null;
    if (!best) { cu.uStation.value.w = 0; cu.uMetarCount.value = 0; return; }
    const { s, m } = best, elev = s.h0 ?? s.ap.elevFt * FT;
    const dir = geodeticToEcef(s.ap.lat, s.ap.lon, 0).normalize();
    cu.uStation.value.set(dir.x, dir.y, dir.z, 1 + elev);
    const COV = { FEW: 0.22, SCT: 0.45, BKN: 0.75, OVC: 0.97, VV: 0.95 };
    let n = 0;
    for (const l of m.clouds) {
      if (n >= 6 || l.base == null) continue;
      const base = elev + l.base * FT;
      const thick = l.type === 'CB' ? 9000 : l.type === 'TCU' ? 4000 : l.cover === 'OVC' ? 550 : l.cover === 'VV' ? 250 : 750;
      cu.uMetar.value[n++].set(l.cover === 'VV' ? elev - 50 : base, base + thick, COV[l.cover] ?? 0.5, l.type === 'CB' ? 1 : 0);
    }
    cu.uMetarCount.value = n;
    if (m.vis != null && best.dd < 25000) this.metarVis = m.vis;
  }

  // ---------------------------------------------------------------- maps (overlays + cloud shadows)
  updateMaps() {
    const d = this.data, W = this.ovW, H = this.ovH, O = this.overlayData;
    const mode = this.on.temperature ? 'temperature' : this.on.precip ? 'precip' : null;
    if (mode) {
      for (let j = 0; j < H; j++) {
        const lat = -90 + j * 180 / (H - 1);
        for (let i = 0; i < W; i++) {
          const lon = -180 + i * 360 / W, k = (j * W + i) * 4;
          if (mode === 'temperature') { const c = tempColor(d.sample(2, 2, lat, lon)); O[k] = c[0]; O[k + 1] = c[1]; O[k + 2] = c[2]; O[k + 3] = 255; }
          else { const c = precipColor(d.sample(2, 0, lat, lon)); if (c) { O[k] = c[0]; O[k + 1] = c[1]; O[k + 2] = c[2]; O[k + 3] = c[3]; } else O[k + 3] = O[k] = O[k + 1] = O[k + 2] = 0; }
        }
      }
      this.overlayTex.needsUpdate = true;
      terrainShared.uOverlayOn.value = 1; terrainShared.uOverlayAlpha.value = mode === 'temperature' ? 0.62 : 0.85;
    } else terrainShared.uOverlayOn.value = 0;
    const S = this.shadowData;
    for (let j = 0; j < 181; j++) for (let i = 0; i < 360; i++) {
      const lat = -90 + j, lon = -180 + i, k = (j * 360 + i) * 4;
      S[k] = Math.min(255, (d.sample(0, 0, lat, lon) || 0) * 255); S[k + 1] = Math.min(255, (d.sample(0, 1, lat, lon) || 0) * 255);
      S[k + 2] = Math.min(255, (d.sample(0, 2, lat, lon) || 0) * 255); S[k + 3] = 255;
    }
    this.shadowTex.needsUpdate = true;
    this.legend = mode ? LEGENDS[mode] : this.on.wind ? LEGENDS.wind : null;
  }

  // ---------------------------------------------------------------- lightning
  updateLightning(f, tgt, range) {
    const d = this.data, cu = this.clouds.uniforms;
    const now = f.time;
    // spawn flashes in cells with real deep convection (CAPE + convective precipitation / reflectivity)
    if (this.on.lightning && d.ready && range < 2.5e6) {
      this.cellScan = (this.cellScan || 0) - f.dt;
      if (this.cellScan <= 0) {
        this.cellScan = 2;
        const R = Math.min(600000, Math.max(120000, range * 2));
        const cells = [];
        const step = 0.5, n = Math.ceil(R / 55000);
        for (let a = -n; a <= n; a++) for (let b = -n; b <= n; b++) {
          const lat = tgt.lat + a * step, lon = tgt.lon + b * step / Math.max(0.2, Math.cos(tgt.lat * DEG));
          const cape = d.sample(1, 2, lat, lon), cp = d.sample(2, 1, lat, lon), refc = d.sample(1, 3, lat, lon);
          const rate = 0.05 * Math.max(0, cp - 0.8) * THREE.MathUtils.smoothstep(cape, 200, 1800) + (refc > 40 ? 0.08 * (refc - 40) / 15 : 0);
          if (rate > 0.004) cells.push({ lat, lon, rate, base: Math.max(400, d.sample(1, 0, lat, lon) || 1500), top: Math.max(6000, d.sample(1, 1, lat, lon) || 9000) });
        }
        this.cells = cells;
      }
      for (const cell of this.cells || []) {
        if (Math.random() < cell.rate * f.dt && this.flashes.length < 8) this.spawnFlash(cell, now);
      }
    }
    // update flashes
    const cam = this.engine.camera.position;
    let k = 0;
    this.flashes = this.flashes.filter(fl => {
      const age = now - fl.t0;
      if (age > fl.life) { if (fl.mesh) { this.boltGroup.remove(fl.mesh); fl.mesh.geometry.dispose(); fl.mesh.material.dispose(); } return false; }
      // return strokes: sharp pulses
      let I = 0;
      for (const s of fl.strokes) { const x = age - s; if (x >= 0) I = Math.max(I, Math.exp(-x * 28)); }
      if (fl.mesh) { fl.mesh.material.uniforms.uI.value = I * 900; fl.mesh.visible = I > 0.02; }
      if (k < 8) cu.uFlash.value[k++].set(fl.pos.x - cam.x, fl.pos.y - cam.y, fl.pos.z - cam.z, I * fl.power);
      return true;
    });
    cu.uFlashCount.value = k;
  }
  spawnFlash(cell, now) {
    const lat = cell.lat + (Math.random() - 0.5) * 0.5, lon = cell.lon + (Math.random() - 0.5) * 0.5;
    const cg = Math.random() < 0.3;
    const h = cg ? cell.base : cell.base + (cell.top - cell.base) * (0.35 + Math.random() * 0.35);
    const pos = geodeticToEcef(lat, lon, h);
    const strokes = [0]; let t = 0; const ns = 1 + Math.floor(Math.random() * 4);
    for (let i = 1; i < ns; i++) { t += 0.04 + Math.random() * 0.12; strokes.push(t); }
    const fl = { t0: now, life: t + 0.35, strokes, pos, power: (cg ? 40 : 25) * (0.5 + Math.random()) };
    if (cg) {
      let seed = Math.random() * 1e9; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
      const segs = boltSegments(h, rnd);
      const pos3 = new Float32Array(segs.length / 7 * 6), dep = new Float32Array(segs.length / 7 * 2);
      for (let i = 0, j = 0; i < segs.length; i += 7, j++) { pos3.set(segs.slice(i, i + 6), j * 6); dep[j * 2] = dep[j * 2 + 1] = segs[i + 6]; }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos3, 3)); g.setAttribute('depth', new THREE.BufferAttribute(dep, 1));
      const m = new THREE.LineSegments(g, BOLT_MAT());
      m.matrixAutoUpdate = false;
      m.matrix.copy(enuMatrix(lat, lon)).setPosition(pos);
      m.matrixWorldNeedsUpdate = true; m.frustumCulled = false;
      this.boltGroup.add(m); fl.mesh = m;
    }
    this.flashes.push(fl);
  }

  // ---------------------------------------------------------------- rain / snow near the camera
  buildPrecip() {
    const N = this.engine.mobile ? 5000 : 14000;
    const seed = new Float32Array(N * 2 * 3), end = new Float32Array(N * 2);
    for (let i = 0; i < N; i++) { const a = Math.random(), b = Math.random(), c = Math.random(); seed.set([a, b, c, a, b, c], i * 6); end[i * 2] = 0; end[i * 2 + 1] = 1; }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * 6), 3));
    g.setAttribute('seed', new THREE.BufferAttribute(seed, 3)); g.setAttribute('end', new THREE.BufferAttribute(end, 1));
    this.precipMat = new THREE.ShaderMaterial({
      vertexShader: PRECIP_VERT, fragmentShader: PRECIP_FRAG, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 }, uBox: { value: 60 }, uFall: { value: 8 }, uLen: { value: 0.6 }, uOff: { value: new THREE.Vector3() }, uWind: { value: new THREE.Vector3() }, uSnow: { value: 0 }, uCol: { value: new THREE.Vector3() } },
    });
    this.precip = new THREE.LineSegments(g, this.precipMat);
    this.precip.frustumCulled = false; this.precip.matrixAutoUpdate = false; this.precip.visible = false;
    this.engine.scene.add(this.precip);
  }
  updatePrecip(f) {
    const d = this.data, P = this.precip, u = this.precipMat.uniforms;
    if (!this.on.rain || !d.ready) { P.visible = false; return; }
    const g = f.camGeo;
    const pr = d.sample(2, 0, g.lat, g.lon) || 0;
    const top = Math.max(d.sample(5, 0, g.lat, g.lon) || 0, d.sample(1, 0, g.lat, g.lon) || 0, 1500);
    const ground = this.engine.globe.heightAt(g.lat, g.lon) ?? 0;
    if (pr < 0.1 || g.h > ground + top || this.engine.controls.range > 20000 && this.engine.controls.mode !== 'free') { P.visible = false; return; }
    P.visible = true;
    const snow = (d.sample(2, 2, g.lat, g.lon) ?? 5) < 0.8;
    const enu = enuMatrix(g.lat, g.lon);
    P.matrix.copy(enu).setPosition(this.engine.camera.position); P.matrixWorldNeedsUpdate = true;
    const box = 60;
    // world-fixed particles: camera position in the local frame, modulo the box
    const e = tmpV.setFromMatrixColumn(enu, 0), n = tmpV2.setFromMatrixColumn(enu, 1);
    const cp = this.engine.camera.position;
    const uz = new THREE.Vector3().setFromMatrixColumn(enu, 2);
    u.uOff.value.set(((cp.dot(e) % box) + box) % box, ((cp.dot(n) % box) + box) % box, ((cp.dot(uz) % box) + box) % box);
    const [wu, wv] = this.windAt(g.lat, g.lon);
    u.uWind.value.set(wu, wv, 0).multiplyScalar(snow ? 0.6 : 0.3);
    u.uTime.value = f.time % 1000; u.uBox.value = box;
    u.uFall.value = snow ? 1.2 : 8.5; u.uLen.value = snow ? 0.05 : 0.55; u.uSnow.value = snow ? 1 : 0;
    const amb = f.sunI * 0.0016 * THREE.MathUtils.clamp(f.sunDir.dot(cp.clone().normalize()) * 4 + 0.3, 0.02, 1) + 0.0004;
    u.uCol.value.setScalar(amb * (snow ? 2.5 : 1) * Math.min(1, 0.25 + pr / 6));
    const N = this.precip.geometry.attributes.end.count / 2;
    this.precip.geometry.setDrawRange(0, Math.round(N * Math.min(1, 0.15 + pr / 8)) * 2);
  }

  // ---------------------------------------------------------------- wind particles
  updateWind(f) {
    if (!this.on.wind || !this.data.ready) { if (this.wind) this.wind.mesh.visible = false; return; }
    const N = this.engine.mobile ? 2500 : 7000, TR = 8;
    if (!this.wind) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * (TR - 1) * 6), 3));
      g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(N * (TR - 1) * 8), 4));
      const mesh = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthTest: false, depthWrite: false }));
      mesh.frustumCulled = false; this.windScene.add(mesh);
      this.wind = { mesh, p: Array.from({ length: N }, () => ({ lat: 0, lon: 0, h: 0, age: 1e9, life: 0, tr: [] })), origin: new THREE.Vector3() };
    }
    const W = this.wind, c = this.engine.controls, cam = this.engine.camera;
    W.mesh.visible = true;
    const range = c.mode === 'free' ? 30000 : c.range;
    const tgt = c.mode === 'free' ? f.camGeo : c.target;
    const R = Math.min(9e6, range * 1.4);
    const k = Math.max(4, range / 2500);
    W.origin.copy(geodeticToEcef(tgt.lat, tgt.lon, 0));
    W.mesh.position.copy(W.origin);
    const pos = W.mesh.geometry.attributes.position.array, col = W.mesh.geometry.attributes.color.array;
    let vi = 0, ci = 0;
    for (const p of W.p) {
      p.age += f.dt;
      if (p.age > p.life || haversine(p.lat, p.lon, tgt.lat, tgt.lon) > R) {
        const brg = Math.random() * 360, dist = Math.sqrt(Math.random()) * R;
        const q = destination(tgt.lat, tgt.lon, brg, dist); p.lat = q.lat; p.lon = q.lon;
        p.h = Math.max(0, this.engine.globe.heightAt(p.lat, p.lon) ?? 0) + Math.max(150, range * 0.004);
        p.age = 0; p.life = 2 + Math.random() * 4; p.tr.length = 0;
      }
      const [u, v] = this.windAt(p.lat, p.lon);
      const sp = Math.hypot(u, v);
      p.lat += v * f.dt * k / 111320; p.lon += u * f.dt * k / (111320 * Math.max(0.05, Math.cos(p.lat * DEG)));
      if (p.lat > 89 || p.lat < -89) p.age = 1e9;
      const e = geodeticToEcef(p.lat, p.lon, p.h).sub(W.origin);
      p.tr.unshift(e); if (p.tr.length > TR) p.tr.pop();
      const cc = windColor(sp);
      const fade = Math.min(1, p.age * 2, (p.life - p.age) * 2);
      const vis = !this.occluded(e, cam);
      for (let i = 0; i < TR - 1; i++) {
        const a = p.tr[i], b = p.tr[i + 1];
        if (a && b && vis) {
          pos[vi++] = a.x; pos[vi++] = a.y; pos[vi++] = a.z; pos[vi++] = b.x; pos[vi++] = b.y; pos[vi++] = b.z;
          const al = fade * (1 - i / (TR - 1)) * 0.9;
          col[ci++] = cc.r; col[ci++] = cc.g; col[ci++] = cc.b; col[ci++] = al;
          col[ci++] = cc.r; col[ci++] = cc.g; col[ci++] = cc.b; col[ci++] = al * 0.7;
        }
      }
    }
    W.mesh.geometry.setDrawRange(0, vi / 3);
    W.mesh.geometry.attributes.position.needsUpdate = true; W.mesh.geometry.attributes.color.needsUpdate = true;
  }
  occluded(rel, cam) { // behind the Earth as seen from the camera
    const p = tmpV.copy(rel).add(this.wind.origin);
    return p.dot(tmpV2.copy(cam.position).sub(p)) < 0 && cam.position.length() > p.length() * 1.0005 && p.clone().normalize().dot(cam.position.clone().sub(p).normalize()) < -0.05;
  }

  overlay(f, engine) {
    if (this.on.wind && this.wind?.mesh.visible) {
      const r = engine.renderer; r.setRenderTarget(null);
      r.render(this.windScene, engine.camera);
    }
    this.updateCycloneLabels(engine);
  }
  updateCycloneLabels(engine) {
    if ((this._cyc = (this._cyc || 0) + 1) % 3) return;
    const W = this.app.overlay.w, H = this.app.overlay.h;
    const show = this.on.clouds;
    this.cycloneEls ||= new Map();
    for (const cy of this.cyclones) {
      let el = this.cycloneEls.get(cy.id);
      if (!el) { el = document.createElement('div'); el.className = 'cyclone'; this.cycloneRoot.appendChild(el); this.cycloneEls.set(cy.id, el); }
      const p = show && projectPoint(geodeticToEcef(cy.lat, cy.lon, 12000), engine.camera, W, H, {});
      if (!p) { el.style.display = 'none'; continue; }
      el.style.display = '';
      const cat = cy.kt >= 137 ? 5 : cy.kt >= 113 ? 4 : cy.kt >= 96 ? 3 : cy.kt >= 83 ? 2 : cy.kt >= 64 ? 1 : 0;
      el.innerHTML = `<b>🌀 ${cy.name}</b><span>${cat ? 'Huracán cat. ' + cat : cy.cls === 'TS' ? 'Tormenta tropical' : 'Depresión tropical'} · ${cy.kt} kt · ${cy.hpa} hPa</span>`;
      el.style.transform = `translate(${p.x - 60}px, ${H - p.y}px)`;
    }
  }
}
