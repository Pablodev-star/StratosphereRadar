// Live weather data service. Primary global source: NOAA GFS (0.25°/0.5°/1° by quality) from the AWS
// Open Data bucket: no API key, no rate limit, CORS enabled, new model run every 6 h, hourly steps.
// We keep the two forecast hours bracketing the (simulated) current time and blend them on the GPU,
// so clouds move continuously between hourly states; when a newer run is published it replaces the
// old one seamlessly.
import * as THREE from 'three';
import { LEVELS, NLAYERS } from './gfsSpec.js';

const BUCKET = 'https://noaa-gfs-bdp-pds.s3.amazonaws.com';
const H = 3600e3;
const pad = (n, l) => String(n).padStart(l, '0');

function product(res) {
  return res === '0p25' ? 'pgrb2.0p25' : res === '1p00' ? 'pgrb2.1p00' : 'pgrb2full.0p50';
}
function cycleUrl(t, fh, res) {
  const d = new Date(t);
  const ymd = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}`, cc = pad(d.getUTCHours(), 2);
  return `${BUCKET}/gfs.${ymd}/${cc}/atmos/gfs.t${cc}z.${product(res)}.f${pad(fh, 3)}`;
}

export class WeatherData {
  constructor(res = '0p50') {
    this.res = res;
    this.step = res === '0p25' ? 1 : 3; // hourly at 0.25°, 3-hourly at 0.5° and 1°
    this.worker = new Worker(new URL('./gfsWorker.js', import.meta.url), { type: 'module' });
    this.pending = new Map(); this.nextId = 1;
    this.worker.onmessage = ({ data }) => { const p = this.pending.get(data.id); if (p) { this.pending.delete(data.id); data.ok ? p.res(data) : p.rej(new Error(data.error)); } };
    this.hours = new Map(); // fh -> {state:'loading'|'ready', data, tex3, texArr}
    this.cycle = null; this.status = { source: 'NOAA GFS', cycle: null, error: '', loading: false };
    this.listeners = new Set();
    this.A = null; this.B = null; this.t = 0;
  }
  on(f) { this.listeners.add(f); }

  async findCycle() {
    let t = Math.floor((Date.now() - 3.5 * H) / (6 * H)) * 6 * H;
    for (let k = 0; k < 4; k++, t -= 6 * H) {
      try { const r = await fetch(cycleUrl(t, this.step, this.res) + '.idx'); if (r.ok) return t; } catch { }
    }
    return null;
  }

  async refreshCycle() {
    const c = await this.findCycle();
    if (c && c !== this.cycle) {
      const first = !this.cycle;
      this.cycle = c; this.status.cycle = new Date(c).toISOString().slice(0, 13) + 'Z';
      if (!first) { this.old = this.hours; } // keep old run on screen until the new hours are ready
      this.hours = new Map();
    }
    this.lastCycleCheck = Date.now();
  }

  load(fh) {
    if (this.hours.has(fh)) return this.hours.get(fh);
    const e = { state: 'loading', fh };
    this.hours.set(fh, e);
    const id = this.nextId++;
    this.status.loading = true;
    new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.worker.postMessage({ id, url: cycleUrl(this.cycle, fh, this.res) }); })
      .then(d => {
        Object.assign(e, { state: 'ready', ni: d.ni, nj: d.nj, layersF: d.layersF });
        const t3 = new THREE.Data3DTexture(d.cov, d.ni, d.nj, LEVELS.length);
        t3.format = THREE.RedFormat; t3.type = THREE.UnsignedByteType;
        t3.minFilter = t3.magFilter = THREE.LinearFilter; t3.wrapS = THREE.RepeatWrapping; t3.wrapT = t3.wrapR = THREE.ClampToEdgeWrapping;
        t3.unpackAlignment = 1; t3.needsUpdate = true;
        const ta = new THREE.DataArrayTexture(d.layers, d.ni, d.nj, NLAYERS);
        ta.format = THREE.RGBAFormat; ta.type = THREE.HalfFloatType;
        ta.minFilter = ta.magFilter = THREE.LinearFilter; ta.wrapS = THREE.RepeatWrapping; ta.wrapT = THREE.ClampToEdgeWrapping; ta.needsUpdate = true;
        e.tex3 = t3; e.texArr = ta;
        this.status.loading = [...this.hours.values()].some(h => h.state === 'loading');
        this.status.error = '';
        for (const f of this.listeners) f(this);
      })
      .catch(err => { this.hours.delete(fh); this.status.error = err.message; this.status.loading = false; this.retryAt = Date.now() + 60e3; });
    return e;
  }

  // called every frame with the simulated time; returns true when A/B changed
  update(ms) {
    if (!this.cycle) {
      if (!this.finding && !(this.retryAt > Date.now())) { this.finding = true; this.refreshCycle().finally(() => { this.finding = false; if (!this.cycle) this.retryAt = Date.now() + 120e3; }); }
      return false;
    }
    if (Date.now() - this.lastCycleCheck > 20 * 60e3 && !this.finding) { this.finding = true; this.refreshCycle().finally(() => this.finding = false); }
    const st = this.step;
    const hrs = THREE.MathUtils.clamp((ms - this.cycle) / H, st, 120 - st - 0.001);
    const fa = Math.floor(hrs / st) * st, fb = fa + st;
    if (this.retryAt > Date.now()) { } else { this.load(fa); this.load(fb); }
    const a = this.hours.get(fa), b = this.hours.get(fb);
    let A = a?.state === 'ready' ? a : null, B = b?.state === 'ready' ? b : null;
    if (!A && !B && this.A) return false; // keep showing what we have
    if (!A) A = B; if (!B) B = A;
    if (!A) return false;
    this.t = A === B ? 0 : (hrs - fa) / st;
    const changed = A !== this.A || B !== this.B;
    this.A = A; this.B = B;
    if (changed) {
      // free textures that are no longer needed
      for (const [fh, h] of this.hours) if (fh < fa - st || fh > fb + st) { h.tex3?.dispose(); h.texArr?.dispose(); this.hours.delete(fh); }
      if (this.old) { for (const h of this.old.values()) { h.tex3?.dispose(); h.texArr?.dispose(); } this.old = null; }
    }
    return changed;
  }
  get ready() { return !!this.A; }

  // bilinear CPU sample of layer/channel at lat/lon, blended in time
  sample(layer, ch, lat, lon) {
    if (!this.A) return null;
    const s = h => {
      const { ni, nj, layersF } = h;
      const x = (((lon % 360) + 360) % 360) / 360 * ni, y = (90 - lat) / 180 * (nj - 1);
      const x0 = Math.floor(x), y0 = Math.min(nj - 2, Math.max(0, Math.floor(y))), fx = x - x0, fy = y - y0;
      const i0 = x0 % ni, i1 = (x0 + 1) % ni, base = layer * ni * nj * 4;
      const g = (i, j) => layersF[base + (j * ni + i) * 4 + ch];
      return (g(i0, y0) * (1 - fx) + g(i1, y0) * fx) * (1 - fy) + (g(i0, y0 + 1) * (1 - fx) + g(i1, y0 + 1) * fx) * fy;
    };
    const a = s(this.A);
    return this.B === this.A ? a : a + (s(this.B) - a) * this.t;
  }
}
