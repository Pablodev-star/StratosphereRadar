// Aircraft state store with physically based dead reckoning between ADS-B updates.
// Between reports each aircraft keeps flying: ground speed + measured acceleration, track +
// measured turn rate (constant-rate arc), vertical speed, until the next real report arrives.
// Then the error between prediction and report is smoothly blended out (no teleporting).
import { destination, DEG, FT, KT, haversine } from '../core/geo.js';
import { typeInfo, iconClass } from './aircraftTypes.js';

const EARTH_R = 6371008.8;
const G = 9.80665;

export class Aircraft {
  constructor(d) {
    this.hex = d.hex; this.history = []; this.trail = [];
    this.err = { e: 0, n: 0, h: 0, t: 0 };
    this.turn = 0; this.acc = 0;
    this.state = { lat: d.lat, lon: d.lon, h: 0, track: d.track, gs: d.gs, vs: d.vs, pitch: 0, roll: 0, ground: d.ground };
    this.apply(d, true);
  }
  apply(d, first = false) {
    const prev = this.fix;
    if (prev && d.t <= prev.t) { this.meta(d); return false; }
    // error blending: where were we predicting vs new prediction at render time
    if (!first && this.state) {
      const pred = this.predict(Date.now(), true);
      this.fix = d; this.estimateRates(prev, d);
      const next = this.predict(Date.now(), true);
      const dn = (pred.lat - next.lat) * DEG * EARTH_R, de = ((pred.lon - next.lon + 540) % 360 - 180) * DEG * EARTH_R * Math.cos(next.lat * DEG);
      // big discontinuities (data gaps) snap instead of sliding
      if (Math.hypot(dn, de) < 3000) this.err = { e: de, n: dn, h: pred.h - next.h, t: 1.6, trk: ((pred.track - next.track + 540) % 360) - 180 };
      else this.err = { e: 0, n: 0, h: 0, t: 0, trk: 0 };
    } else { this.fix = d; }
    this.meta(d);
    this.history.push({ t: d.t, lat: d.lat, lon: d.lon, alt: this.altOf(d), gs: d.gs, ground: d.ground });
    if (this.history.length > 600) this.history.shift();
    this.lastSeen = Date.now();
    return true;
  }
  meta(d) {
    for (const k of ['callsign', 'reg', 'type', 'cat', 'desc', 'owner', 'squawk', 'emergency', 'ias', 'tas', 'mach', 'navAlt', 'navQnh', 'navHdg', 'oat', 'windDir', 'windSpd', 'src', 'country', 'mlat'])
      if (d[k] !== undefined && d[k] !== '' && d[k] !== null) this[k] = d[k];
    this.info = typeInfo(this.type, this.cat);
    this.icon = iconClass(this.info, this.type);
    this.lastSeen = Date.now();
  }
  estimateRates(a, b) {
    if (!a) return;
    const dt = (b.t - a.t) / 1000;
    if (dt < 0.5 || dt > 60) { this.turn *= 0.5; this.acc *= 0.5; return; }
    let dtr = ((b.track - a.track + 540) % 360) - 180;
    const turn = THREE_clamp(dtr / dt, -4, 4);
    const acc = THREE_clamp((b.gs - a.gs) / dt, -4, 4);
    // low-pass the rate estimates against noise
    this.turn = this.turn * 0.4 + turn * 0.6;
    this.acc = this.acc * 0.4 + acc * 0.6;
    if (b.gs < 3) { this.turn = 0; }
  }
  altOf(d) {
    if (d.ground) return null;
    const qnh = this.qnhAt?.(d.lat, d.lon);
    if (d.altBaro != null && qnh) return d.altBaro + (qnh - 1013.25) * 8.43; // ~27 ft/hPa
    if (d.altGeom != null) return d.altGeom;
    return d.altBaro;
  }
  // predict state at wall time ms
  predict(ms, raw = false) {
    const f = this.fix;
    let dt = (ms - f.t) / 1000;
    dt = Math.max(0, Math.min(dt, 120)); // stop extrapolating after 2 minutes of silence
    // rates decay with time since the last report (an aircraft does not turn forever)
    const decay = Math.exp(-dt / 25);
    const turn = this.turn * decay;
    const acc0 = (f.ground && f.gs < 1 && this.acc <= 0) ? 0 : this.acc;
    const acc = acc0 * Math.exp(-dt / 15);
    let gs = Math.max(0, f.gs + acc0 * 15 * (1 - Math.exp(-dt / 15)));
    const vAvg = Math.max(0, f.gs + acc0 * 15 * (1 - (15 / Math.max(dt, 1e-3)) * (1 - Math.exp(-dt / 15))));
    let lat, lon, trk;
    if (Math.abs(turn) > 0.05 && vAvg > 1) {
      // constant-rate turn arc (track measured clockwise from north)
      const w = this.turn * DEG;
      const th0 = f.track * DEG;
      // integrate the decaying turn rate exactly: theta(t) = th0 + w*tau*(1-exp(-t/tau))
      const tau = 25; const steps = Math.min(24, Math.ceil(dt / 2) + 1);
      let e = 0, n = 0, prevT = 0;
      for (let i = 1; i <= steps; i++) {
        const t = (dt * i) / steps, h = t - prevT, tm = (t + prevT) / 2;
        const th = th0 + w * tau * (1 - Math.exp(-tm / tau));
        const v = f.gs + acc0 * 15 * (1 - Math.exp(-tm / 15));
        e += Math.sin(th) * Math.max(0, v) * h; n += Math.cos(th) * Math.max(0, v) * h; prevT = t;
      }
      trk = (f.track + this.turn * tau * (1 - Math.exp(-dt / tau)) + 360) % 360;
      const dist = Math.hypot(e, n), brg = Math.atan2(e, n) / DEG;
      ({ lat, lon } = destination(f.lat, f.lon, brg, dist));
    } else {
      trk = f.track;
      ({ lat, lon } = destination(f.lat, f.lon, f.track, vAvg * dt));
    }
    let h = this.altOf(f);
    const ground = f.ground || h == null;
    let vs = f.vs;
    if (!ground) {
      h += vs * dt * Math.exp(-dt / 90);
      if (h < -400) h = -400;
    }
    const out = { lat, lon, h, track: trk, gs, vs, ground, turn, acc };
    if (!raw && this.err.t > 0) {
      const k = Math.max(0, this.err.t / 1.6);
      const s = k * k * (3 - 2 * k);
      out.lat += (this.err.n * s) / EARTH_R / DEG;
      out.lon += (this.err.e * s) / (EARTH_R * Math.cos(out.lat * DEG)) / DEG;
      if (out.h != null && this.err.h != null && isFinite(this.err.h)) out.h += this.err.h * s;
      out.track = (out.track + (this.err.trk || 0) * s + 360) % 360;
    }
    return out;
  }
  // per-frame update; groundHeight(lat, lon) gives terrain/airport height
  update(ms, dt, groundHeight) {
    if (this.err.t > 0) this.err.t = Math.max(0, this.err.t - dt);
    const p = this.predict(ms);
    const s = this.state;
    s.lat = p.lat; s.lon = p.lon; s.track = p.track; s.gs = p.gs; s.vs = p.vs; s.ground = p.ground;
    const gh = groundHeight(p.lat, p.lon);
    if (p.ground || p.h == null) s.h = (gh ?? 0);
    else {
      s.h = p.h;
      if (gh != null && s.h < gh + 2) s.h = gh + 2; // never below the surface
    }
    s.agl = gh != null ? s.h - gh : null;
    // attitude: flight path angle + AoA, bank from coordinated turn
    const fpa = s.ground ? 0 : Math.atan2(p.vs, Math.max(30, p.gs));
    const aoa = s.ground ? 0 : (p.gs < 90 ? 6 : p.gs < 140 ? 4 : 2) * DEG;
    const targetPitch = fpa + aoa + (s.ground && p.acc > 1.2 && p.gs > 60 ? 4 * DEG * Math.min(1, (p.gs - 60) / 20) : 0);
    const targetRoll = s.ground ? 0 : Math.atan((Math.max(p.gs, 30) * p.turn * DEG) / G);
    s.pitch += (targetPitch - s.pitch) * Math.min(1, dt * 2);
    s.roll += (THREE_clamp(targetRoll, -0.6, 0.6) - s.roll) * Math.min(1, dt * 1.5);
    // flight phase
    s.phase = this.phase(s, p);
    return s;
  }
  phase(s, p) {
    if (s.ground) {
      if (p.gs < 1) return 'parked';
      if (p.gs > 35 * KT) return p.acc > 0.4 ? 'takeoff' : p.acc < -0.4 ? 'landing' : 'runway';
      return p.gs < 1.5 && p.acc < 0 ? 'pushback' : 'taxi';
    }
    if (s.agl != null && s.agl < 1500 && p.vs < -1.5) return 'approach';
    if (s.agl != null && s.agl < 1500 && p.vs > 1.5) return 'departure';
    if (p.vs > 2.5) return 'climb';
    if (p.vs < -2.5) return 'descent';
    return 'cruise';
  }
}
function THREE_clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

export class TrafficStore {
  constructor() { this.map = new Map(); this.listeners = new Set(); this.qnhAt = null; }
  ingest(list, kind, region) {
    const t = Date.now();
    const seen = new Set();
    for (const d of list) {
      if (!d.hex) continue;
      seen.add(d.hex);
      let a = this.map.get(d.hex);
      if (!a) { a = new Aircraft(d); a.qnhAt = this.qnhAt; this.map.set(d.hex, a); }
      else {
        // regional data (more detailed, fresher) has priority over the global snapshot
        if (kind === 'global' && a.fix.src !== 'OpenSky' && t - a.lastSeen < 60000) continue;
        a.apply(d);
      }
    }
    // remove aircraft that disappeared from the covered region
    for (const [hex, a] of this.map) {
      const age = t - a.lastSeen;
      if (age > 180000) this.map.delete(hex);
      else if (kind === 'regional' && region && !seen.has(hex) && age > 20000 && a.fix.src !== 'OpenSky') {
        if (haversine(region.lat, region.lon, a.state.lat, a.state.lon) < region.radiusNm * 1852 * 0.9) this.map.delete(hex);
      }
    }
    for (const f of this.listeners) f(this);
  }
  get(hex) { return this.map.get(hex); }
  get size() { return this.map.size; }
  values() { return this.map.values(); }
}
