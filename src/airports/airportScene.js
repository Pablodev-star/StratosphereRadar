// Builds a complete 3D airport from real data:
//  - runways: OurAirports thresholds/widths (+ OSM), ICAO markings & lighting systems, PAPI
//  - taxiways/taxilanes/aprons/stands/holding points/signs/terminals/hangars/tower/windsock/
//    jet bridges from OpenStreetMap (Overpass API)
import * as THREE from 'three';
import { apiFetch } from '../core/net.js';
import { geodeticToEcef, enuMatrix, toLocalEN, fromLocalEN, FT, DEG } from '../core/geo.js';
import { DEM } from '../core/dem.js';
import { litMaterial } from '../render/litMaterial.js';
import { LightField, STEADY, STROBE, BEACON, RABBIT, PAPI, WIGWAG } from '../render/lightField.js';
import { TriBuf, polygon, rect, strip, disc, samplePoly, offsetPoly, polyLength, pointInPoly, closestOnPoly, extrude } from './geomkit.js';
import { glyphTriangles } from './runwayFont.js';
import { buildTower } from './tower.js';

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
const osmCache = new Map();
const EARTH_R = 6371000;

const C = {
  asphalt: [0.055, 0.057, 0.06], rubber: [0.03, 0.03, 0.032], concrete: [0.32, 0.32, 0.3], apron: [0.26, 0.26, 0.25],
  taxiway: [0.075, 0.077, 0.08], white: [0.82, 0.82, 0.8], yellow: [0.85, 0.62, 0.05], red: [0.55, 0.03, 0.02], black: [0.02, 0.02, 0.02],
  grass: [0.07, 0.1, 0.04], terminalWall: [0.55, 0.6, 0.66], terminalRoof: [0.42, 0.43, 0.45], hangarWall: [0.62, 0.62, 0.6], hangarRoof: [0.45, 0.47, 0.5],
  building: [0.6, 0.56, 0.5], buildingRoof: [0.35, 0.33, 0.32],
};
// light colours (HDR)
const L = {
  white: [60, 58, 50], yellow: [70, 50, 8], green: [5, 55, 18], red: [60, 2, 1], blue: [3, 8, 60], amber: [70, 35, 2], approach: [90, 86, 74],
};

export async function overpass(query) {
  if (osmCache.has(query)) return osmCache.get(query);
  let lastErr;
  // try mirrors in order of last success, each with a timeout (public Overpass servers can stall)
  for (const url of [...OVERPASS]) {
    try {
      const r = await apiFetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(query), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      osmCache.set(query, j);
      if (OVERPASS[0] !== url) { OVERPASS.splice(OVERPASS.indexOf(url), 1); OVERPASS.unshift(url); }
      return j;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

export class AirportScene {
  constructor(system, ap, details) {
    this.sys = system; this.ap = ap; this.details = details;
    this.group = new THREE.Group(); this.group.name = 'airport:' + ap.icao;
    this.stands = []; this.holds = []; this.taxiways = []; this.runways = []; this.papis = []; this.terminals = [];
    this.floodlights = []; this.jetways = []; this.windsocks = []; this.tower = null;
    this.state = 'init';
  }

  // ------------------------------------------------------------------ frame
  local(lat, lon) { return toLocalEN(this.ap.lat, this.ap.lon, lat, lon); }
  latlon(e, n) { return fromLocalEN(this.ap.lat, this.ap.lon, e, n); }
  z(e, n) {
    const [lat, lon] = this.latlon(e, n);
    const h = this.dem.sample(lat, lon) ?? this.h0;
    return h - this.h0 - (e * e + n * n) / (2 * EARTH_R);
  }
  heightAt(lat, lon) { // absolute (ellipsoid-ish) height of the airport surface
    const h = this.dem.sample(lat, lon);
    return h == null ? null : h + 0.12;
  }
  contains(lat, lon) { return lat > this.bbox[0] && lat < this.bbox[2] && lon > this.bbox[1] && lon < this.bbox[3]; }

  async build() {
    const ap = this.ap, rw = (this.details.rwy || []).filter(r => r.le.lat != null && r.he.lat != null);
    // bounding box from runways (fallback 2.5 km)
    let la0 = ap.lat - 0.025, la1 = ap.lat + 0.025, lo0 = ap.lon - 0.03, lo1 = ap.lon + 0.03;
    for (const r of rw) for (const e of [r.le, r.he]) { la0 = Math.min(la0, e.lat - 0.012); la1 = Math.max(la1, e.lat + 0.012); lo0 = Math.min(lo0, e.lon - 0.016); lo1 = Math.max(lo1, e.lon + 0.016); }
    this.bbox = [la0, lo0, la1, lo1];
    this.dem = await new DEM(15).load(la0, lo0, la1, lo1);
    this.h0 = this.dem.sample(ap.lat, ap.lon) ?? ap.elevFt * FT;
    // place the local ENU frame (X east, Y north, Z up)
    const origin = geodeticToEcef(ap.lat, ap.lon, this.h0);
    const m = enuMatrix(ap.lat, ap.lon);
    m.setPosition(origin);
    this.group.matrixAutoUpdate = false; this.group.matrix.copy(m); this.group.matrixWorldNeedsUpdate = true;
    this.frame = m.clone(); this.frameInv = m.clone().invert();
    this.up = geodeticToEcef(ap.lat, ap.lon, 1).sub(geodeticToEcef(ap.lat, ap.lon, 0)).normalize();

    this.surf = new TriBuf(); this.paint = new TriBuf(); this.bldg = new TriBuf();
    this.lights = new LightField(4096);
    this.group.add(this.lights.mesh);
    const zf = (e, n) => this.z(e, n);
    this.zf = zf;

    // runways from OurAirports immediately
    for (const r of rw) this.addRunway(r);
    this.flush();
    this.state = 'runways';
    // then real-world details from OSM
    try {
      const q = `[out:json][timeout:60][bbox:${la0},${lo0},${la1},${lo1}];(nwr["aeroway"];way["building"];nwr["man_made"="tower"]["tower:type"="communication"];node["highway"="street_lamp"];);out geom qt;`;
      const osm = await overpass(q);
      this.addOSM(osm);
      this.state = 'complete';
      this.sys.app.city?.invalidate(this.bbox);
    } catch (e) {
      console.warn('OSM airport (Overpass), using vector tiles', e);
      try {
        const osm = await this.sys.app.city?.aerowayFallback(this.bbox);
        if (!osm?.elements?.length) throw new Error('no vector data');
        this.addOSM(osm);
        this.state = 'complete';
        this.source = 'tiles';
      } catch (e2) { console.warn('OSM airport fallback', e2); this.state = 'runways-only'; }
    }
    if (!this.tower && ap.type <= 1) this.addTower(null);
    this.flush();
  }

  flush() {
    // replace merged meshes
    for (const k of ['surfMesh', 'paintMesh', 'bldgMesh']) if (this[k]) { this.group.remove(this[k]); this[k].geometry.dispose(); }
    if (!this.surf.empty) { this.surfMesh = new THREE.Mesh(this.surf.geometry(), litMaterial({ vertexColors: true, rough: 0.85, bias: 0.0006 })); this.group.add(this.surfMesh); }
    if (!this.paint.empty) { this.paintMesh = new THREE.Mesh(this.paint.geometry(), litMaterial({ vertexColors: true, rough: 0.55, bias: 0.0011 })); this.group.add(this.paintMesh); }
    if (!this.bldg.empty) {
      this.bldgMesh = new THREE.Mesh(this.bldg.geometry(), litMaterial({ vertexColors: true, rough: 0.5, metal: 0.25, windows: 1.2, windowColor: [0.62, 0.78, 1.0], side: THREE.DoubleSide }));
      this.group.add(this.bldgMesh);
    }
    for (const o of [this.surfMesh, this.paintMesh, this.bldgMesh]) if (o) o.frustumCulled = false;
    this.lights.commit();
  }

  // ------------------------------------------------------------------ runways
  addRunway(r) {
    const zf = this.zf;
    const A = this.local(r.le.lat, r.le.lon), B = this.local(r.he.lat, r.he.lon);
    const dx = B[0] - A[0], dy = B[1] - A[1], len = Math.hypot(dx, dy);
    if (len < 100) return;
    const u = [dx / len, dy / len], v = [-u[1], u[0]];
    const W = Math.max(10, (r.wid || 100) * FT);
    const mid = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];
    const concrete = /CON|PEM/i.test(r.sfc);
    const paved = !/GRS|GRA|TURF|DIRT|GRV|SAND|GRASS|SOIL/i.test(r.sfc || '');
    const precision = this.ap.type <= 1 && len > 1800 && W >= 30;
    const rwy = { A, B, u, v, W, len, le: r.le, he: r.he, precision, paved };
    this.runways.push(rwy);
    // surface + shoulders
    rect(this.surf, mid, u, len + 6, W + (precision ? 15 : 0), paved ? [0.12, 0.12, 0.12] : C.grass, zf, 0.05, 40);
    rect(this.surf, mid, u, len, W, paved ? (concrete ? C.concrete : C.asphalt) : [0.16, 0.2, 0.08], zf, 0.1, 40);
    if (!paved) return;
    // rubber deposits in touchdown zones
    for (const [T, dir] of [[A, u], [B, [-u[0], -u[1]]]]) rect(this.surf, [T[0] + dir[0] * 550, T[1] + dir[1] * 550], u, 700, W * 0.35, C.rubber, zf, 0.12, 40);

    const P = (o, along, across) => [o[0] + u[0] * along + v[0] * across, o[1] + u[1] * along + v[1] * across];
    const ends = [
      { id: r.le.id, T: A, s: 1, dth: (r.le.dth || 0) * FT },
      { id: r.he.id, T: B, s: -1, dth: (r.he.dth || 0) * FT },
    ];
    const white = C.white;
    const us = s => [u[0] * s, u[1] * s];
    const nStripes = W < 22 ? 4 : W < 28 ? 6 : W < 40 ? 8 : W < 55 ? 12 : 16;
    const isUS = this.ap.country === 'US';
    for (const e of ends) {
      const d = us(e.s); // landing direction
      const at = (along, across) => [e.T[0] + d[0] * along + v[0] * across * e.s, e.T[1] + d[1] * along + v[1] * across * e.s]; // +across = pilot's left
      const t0 = e.dth;
      // displaced threshold arrows
      if (e.dth > 30) {
        for (let k = 20; k < e.dth - 10; k += 40) { rect(this.paint, at(k, 0), d, 20, 0.9, white, zf, 0.2); }
        rect(this.paint, at(e.dth - 1, 0), [d[1], -d[0]], W - 2, 1.0, white, zf, 0.2);
      }
      // threshold piano keys (start 6 m after threshold, 30 m long)
      const keyW = 1.8, gapC = W >= 45 ? 3.6 : 3.0;
      const half = nStripes / 2;
      const span = (W - 6 - gapC) / 2;
      const step = span / half;
      for (let k = 0; k < half; k++) for (const sgn of [-1, 1]) {
        const across = sgn * (gapC / 2 + step * k + step / 2);
        rect(this.paint, at(t0 + 6 + 15, across), d, 30, Math.min(keyW, step * 0.6), white, zf, 0.2);
      }
      // designation (letter closer to the threshold, number beyond)
      const id = (e.id || '').toUpperCase();
      const num = id.replace(/[^0-9]/g, '').padStart(2, '0').slice(-2), letter = id.replace(/[^LCR]/g, '');
      const gh = isUS ? 18 : 9, gw = gh / 1.6, scale = gh / 1.6;
      let along = t0 + 6 + 30 + 12;
      const drawText = (txt, alongStart) => {
        const totalW = txt.length * gw + (txt.length - 1) * gw * 0.5;
        [...txt].forEach((ch, i) => {
          const x0 = -totalW / 2 + i * gw * 1.5;
          glyphTriangles(ch, (a, b, c) => {
            const mp = p => { const across = x0 + p[0] * gw, al = alongStart + p[1] * scale; return at(al, -across); };
            const pa = mp(a), pb = mp(b), pc = mp(c);
            const cr = (pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0]);
            const tri = cr >= 0 ? [pa, pb, pc] : [pa, pc, pb];
            this.paint.tri(...tri.map(p => [p[0], p[1], zf(p[0], p[1]) + 0.22]), white);
          });
        });
      };
      if (letter) { drawText(letter, along); along += gh + 6; }
      drawText(num, along);
      e.numEnd = along + gh;
      // touchdown zone + aiming point
      if (len >= 1200) {
        const aim = len >= 2400 ? 400 : 300;
        const aimW = W >= 45 ? 10 : 6, aimL = W >= 45 ? 60 : 45;
        for (const sgn of [-1, 1]) rect(this.paint, at(t0 + aim + aimL / 2, sgn * (W * 0.2 + aimW / 2)), d, aimL, aimW, white, zf, 0.2);
        const tdz = len >= 2400 ? [[150, 3], [450, 2], [600, 2], [750, 1], [900, 1]] : [[150, 2], [450, 1]];
        for (const [dist, n] of tdz) for (const sgn of [-1, 1]) for (let k = 0; k < n; k++)
          rect(this.paint, at(t0 + dist + 11.25, sgn * (W * 0.2 + 0.9 + k * 3.3)), d, 22.5, 1.8, white, zf, 0.2);
        e.aim = t0 + aim;
      } else e.aim = t0 + 150;
      e.d = d;
    }
    // centreline (30 m stripes, 20 m gaps)
    const s0 = ends[0].numEnd + 12, s1 = len - ends[1].numEnd - 12;
    for (let t = s0; t + 30 < s1; t += 50) rect(this.paint, P(A, t + 15, 0), u, 30, precision ? 0.9 : 0.45, white, zf, 0.2);
    // side stripes
    if (W >= 30) for (const sgn of [-1, 1]) rect(this.paint, P(A, len / 2, sgn * (W / 2 - 1.2)), u, len - 10, 0.9, white, zf, 0.2);

    // ---------------- lighting
    const Lf = this.lights;
    const lit = r.lit || this.ap.type <= 1;
    if (!lit) return;
    const LZ = 0.35;
    const place = (p, col, size, mode = STEADY, phase = 0, dir = null, cone = 0) => {
      const z = zf(p[0], p[1]) + LZ;
      Lf.add(p[0], p[1], z, col[0], col[1], col[2], size, mode, phase, dir ? dir[0] : 0, dir ? dir[1] : 0, 0, cone);
    };
    // edge lights every 60 m
    for (let t = 0; t <= len + 0.1; t += 60) for (const sgn of [-1, 1]) {
      const p = P(A, t, sgn * (W / 2 + 1.5));
      // bidirectional: yellow caution zone in the last 600 m for each direction
      place(p, t > len - 600 ? L.yellow : L.white, 0.35, STEADY, 0, u, 0.0);
      place(p, t < 600 ? L.yellow : L.white, 0.35, STEADY, 0, [-u[0], -u[1]], 0.0);
    }
    for (const e of ends) {
      const d = e.d;
      // threshold (green, towards approach) and runway end (red, towards the runway)
      for (let a = -W / 2 + 1; a <= W / 2 - 1; a += 3) {
        const p = [e.T[0] + d[0] * e.dth + v[0] * a, e.T[1] + d[1] * e.dth + v[1] * a];
        place(p, L.green, 0.35, STEADY, 0, [-d[0], -d[1]], 0.2);
        const q = [e.T[0] + v[0] * a - d[0] * 1, e.T[1] + v[1] * a - d[1] * 1];
        place(q, L.red, 0.35, STEADY, 0, d, 0.2);
      }
      if (rwy.precision) {
        // touchdown zone barrettes (first 900 m)
        for (let t = 60; t <= 900; t += 30) for (const sgn of [-1, 1]) for (let k = 0; k < 3; k++) {
          const p = [e.T[0] + d[0] * (e.dth + t) + v[0] * sgn * (9 + k * 1.5), e.T[1] + d[1] * (e.dth + t) + v[1] * sgn * (9 + k * 1.5)];
          place(p, L.white, 0.25, STEADY, 0, [-d[0], -d[1]], 0.3);
        }
        // approach lighting system (900 m, crossbar at 300 m, sequenced flashers)
        for (let t = 30; t <= 900; t += 30) {
          const base = [e.T[0] - d[0] * t, e.T[1] - d[1] * t];
          for (let k = -2; k <= 2; k++) place([base[0] + v[0] * k * 1.1, base[1] + v[1] * k * 1.1], L.approach, 0.4, STEADY, 0, [-d[0], -d[1]], 0.35);
          if (t === 300) for (let k = -7; k <= 7; k++) if (Math.abs(k) > 2) place([base[0] + v[0] * k * 2, base[1] + v[1] * k * 2], L.approach, 0.4, STEADY, 0, [-d[0], -d[1]], 0.35);
          if (t > 300) place(base, [200, 200, 220], 0.6, RABBIT, t / 900, [-d[0], -d[1]], 0.3);
          if (t <= 270) for (const sgn of [-1, 1]) for (let k = 0; k < 3; k++) place([base[0] + v[0] * sgn * (11 + k * 1.5), base[1] + v[1] * sgn * (11 + k * 1.5)], L.red, 0.35, STEADY, 0, [-d[0], -d[1]], 0.35);
        }
      }
      // PAPI on the left side (as seen by the landing pilot), at the aiming point
      const papiField = new LightField(8);
      papiField.material.uniforms.uUp.value.copy(this.up);
      const angles = [3.5, 3.1667, 2.8333, 2.5];
      const left = [v[0] * e.s, v[1] * e.s];
      for (let k = 0; k < 4; k++) {
        const off = W / 2 + 15 + k * 9;
        const p = [e.T[0] + d[0] * e.aim + left[0] * off, e.T[1] + d[1] * e.aim + left[1] * off];
        const z = zf(p[0], p[1]) + 0.9;
        papiField.add(p[0], p[1], z, 160, 160, 160, 0.55, PAPI, 0, -d[0], -d[1], 0, angles[k]);
      }
      papiField.commit();
      this.group.add(papiField.mesh);
      this.papis.push({ field: papiField, end: e, rwy, id: e.id, angles, T: e.T, d, aim: e.aim });
    }
    // centreline lights (15 m) with end colour coding, per direction
    if (rwy.precision && W >= 40) {
      for (let t = 7.5; t < len; t += 15) {
        const p = P(A, t, 0.6);
        const colFor = remain => remain < 300 ? L.red : remain < 900 ? ((Math.round(t / 15) % 2) ? L.red : L.white) : L.white;
        place(p, colFor(len - t), 0.22, STEADY, 0, u, 0.2);
        place(p, colFor(t), 0.22, STEADY, 0, [-u[0], -u[1]], 0.2);
      }
    }
  }

  // ------------------------------------------------------------------ OpenStreetMap features
  addOSM(osm) {
    const zf = this.zf;
    const ways = [], nodes = [];
    for (const el of osm.elements || []) {
      if (el.type === 'node') nodes.push(el);
      else if (el.type === 'way' && el.geometry) ways.push(el);
      else if (el.type === 'relation' && el.members) {
        // multipolygons: outer rings only (+inner holes)
        const outer = el.members.filter(m => m.role === 'outer' && m.geometry).map(m => m.geometry);
        const inner = el.members.filter(m => m.role === 'inner' && m.geometry).map(m => m.geometry);
        for (const o of outer) ways.push({ type: 'way', tags: el.tags, geometry: o, holes: inner, rel: true });
      }
    }
    const toPts = g => g.map(p => this.local(p.lat, p.lon));
    const isClosed = g => g.length > 3 && g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon;
    const big = this.ap.type === 0;
    // aprons / aerodrome-area surfaces first
    for (const w of ways) {
      const t = w.tags || {};
      if (t.aeroway === 'aerodrome' && isClosed(w.geometry)) this.aerodrome = toPts(w.geometry);
      if ((t.aeroway === 'apron' || t.aeroway === 'helipad') && isClosed(w.geometry)) {
        polygon(this.surf, [toPts(w.geometry), ...(w.holes || []).map(toPts)], t.surface === 'asphalt' ? [0.1, 0.1, 0.1] : C.apron, zf, 0.08);
        this.aprons = this.aprons || []; this.aprons.push(toPts(w.geometry));
      }
    }
    // taxiways & taxilanes
    for (const w of ways) {
      const t = w.tags || {};
      if (t.aeroway !== 'taxiway' && t.aeroway !== 'taxilane') continue;
      const pts = toPts(w.geometry);
      if (isClosed(w.geometry) && t.area === 'yes') { polygon(this.surf, [pts], C.taxiway, zf, 0.09); continue; }
      const width = parseFloat(t.width) || (t.aeroway === 'taxilane' ? 0 : big ? 23 : this.ap.type === 1 ? 18 : 10.5);
      if (width > 0) {
        strip(this.surf, pts, width + (big ? 6 : 0), [0.1, 0.1, 0.1], zf, 0.07);
        strip(this.surf, pts, width, C.taxiway, zf, 0.09);
      }
      // yellow centre line (0.3 m, continuous) — ICAO
      strip(this.paint, pts, 0.3, C.yellow, zf, 0.2, 15);
      if (width > 0 && big) for (const s of [-1, 1]) strip(this.paint, offsetPoly(pts, s * (width / 2 - 0.3)), 0.15, C.yellow, zf, 0.2, 15);
      const tw = { pts, ref: t.ref || '', width, lane: t.aeroway === 'taxilane' };
      this.taxiways.push(tw);
      // lights: green centreline at big airports, blue edge lights elsewhere
      if (t.aeroway === 'taxiway') {
        if (big) samplePoly(pts, 30, (p) => this.lights.add(p[0], p[1], zf(p[0], p[1]) + 0.25, ...L.green, 0.18));
        else if (width > 0) for (const s of [-1, 1]) samplePoly(offsetPoly(pts, s * (width / 2 + 1)), 50, p => this.lights.add(p[0], p[1], zf(p[0], p[1]) + 0.35, ...L.blue, 0.25));
      }
      // taxiway location signs (black/yellow) at the start of named taxiways
      if (tw.ref && pts.length > 1 && polyLength(pts) > 120) {
        const p = pts[0], q = pts[1], dx = q[0] - p[0], dy = q[1] - p[1], Ll = Math.hypot(dx, dy) || 1;
        const side = [dy / Ll, -dx / Ll];
        this.addSign([p[0] + side[0] * (width / 2 + 8) + dx / Ll * 15, p[1] + side[1] * (width / 2 + 8) + dy / Ll * 15], Math.atan2(dy, dx), [{ text: tw.ref, bg: '#111', fg: '#f6c200', border: '#f6c200' }]);
      }
    }
    // jet bridges from OSM
    for (const w of ways) if ((w.tags || {}).aeroway === 'jet_bridge') this.jetways.push({ pts: toPts(w.geometry), osm: true });
    // stands
    for (const w of ways) {
      const t = w.tags || {};
      if (t.aeroway !== 'parking_position') continue;
      const pts = toPts(w.geometry);
      strip(this.paint, pts, 0.25, C.yellow, zf, 0.21, 15);
      const end = pts[pts.length - 1], prev = pts[pts.length - 2] || pts[0];
      const dir = [end[0] - prev[0], end[1] - prev[1]], Ld = Math.hypot(...dir) || 1;
      const u = [dir[0] / Ld, dir[1] / Ld];
      rect(this.paint, [end[0], end[1]], [u[1], -u[0]], 6, 0.4, C.yellow, zf, 0.21);
      this.stands.push({ p: end, u, ref: t.ref || '', heading: (Math.atan2(u[0], u[1]) / DEG + 360) % 360, ll: this.latlon(end[0], end[1]) });
    }
    for (const n of nodes) {
      const t = n.tags || {}; if (!t) continue;
      const p = this.local(n.lat, n.lon);
      if (t.aeroway === 'parking_position' && !this.stands.some(s => Math.hypot(s.p[0] - p[0], s.p[1] - p[1]) < 5)) {
        const tw = this.nearestTaxi(p);
        const u = tw ? tw.dir : [0, 1];
        this.stands.push({ p, u, ref: t.ref || '', heading: (Math.atan2(u[0], u[1]) / DEG + 360) % 360, ll: this.latlon(p[0], p[1]) });
        disc(this.paint, p, 0.8, C.yellow, zf, 0.21, 8);
      }
      if (t.aeroway === 'holding_position') this.addHold(p, t);
      if (t.aeroway === 'windsock') this.addWindsock(p);
      if (t.aeroway === 'control_tower' || (t.man_made === 'tower' && t['tower:type'] === 'communication' && /control|torre|tower|atc/i.test(t.name || ''))) this.addTower(p, t);
      if (t.highway === 'street_lamp') { const z = zf(p[0], p[1]); this.lights.add(p[0], p[1], z + 9, 120, 80, 30, 0.5); this.floodlights.push([p[0], p[1], z + 9, 0.3]); }
    }
    // buildings: terminals (glass, cool interior light), hangars, others
    for (const w of ways) {
      const t = w.tags || {};
      if (!isClosed(w.geometry)) continue;
      const ring = toPts(w.geometry).slice(0, -1);
      if (t.aeroway === 'control_tower' && !this.tower) { const c = ring.reduce((a, p) => [a[0] + p[0] / ring.length, a[1] + p[1] / ring.length], [0, 0]); this.addTower(c, t, ring); continue; }
      const isTerm = t.aeroway === 'terminal' || t.building === 'terminal';
      const isHangar = t.aeroway === 'hangar' || t.building === 'hangar';
      if (!(isTerm || isHangar || t.building || t.aeroway === 'gate')) continue;
      if (!t.building && !isTerm && !isHangar) continue;
      // generic buildings belong to the city layer unless they stand next to an apron
      if (!isTerm && !isHangar && !t.aeroway && !this.nearApron(ring, 80)) continue;
      const levels = parseFloat(t['building:levels']);
      const height = parseFloat(t.height) || (levels ? levels * 4.5 : isTerm ? 22 : isHangar ? 20 : 9);
      const top = extrude(this.bldg, ring, zf, height, isTerm ? C.terminalWall : isHangar ? C.hangarWall : C.building, isTerm ? C.terminalRoof : isHangar ? C.hangarRoof : C.buildingRoof, isTerm ? 1 : isHangar ? 0 : 1, isTerm ? 5 : 3.5);
      if (isTerm) this.terminals.push({ ring, top });
    }
    // apron floodlight masts along apron borders (sodium/LED)
    for (const ring of this.aprons || []) {
      samplePoly(ring, 140, (p) => {
        const z = zf(p[0], p[1]) + 25;
        this.lights.add(p[0], p[1], z, 900, 820, 650, 1.4, STEADY);
        this.floodlights.push([p[0], p[1], z, 1]);
      });
    }
    this.buildFloodMasts();
    this.inferJetways();
    this.buildJetways();
  }

  nearApron(ring, dist) {
    if (!this.aprons) return false;
    const c = ring.reduce((a, p) => [a[0] + p[0] / ring.length, a[1] + p[1] / ring.length], [0, 0]);
    let r = 0; for (const p of ring) r = Math.max(r, Math.hypot(p[0] - c[0], p[1] - c[1]));
    const d = dist + r * 0.5;
    return this.aprons.some(ap => {
      let inside = false;
      for (let i = 0, j = ap.length - 1; i < ap.length; j = i++) {
        const a = ap[i], b = ap[j];
        if (((a[1] > c[1]) !== (b[1] > c[1])) && c[0] < (b[0] - a[0]) * (c[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
        const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy, t = l ? Math.max(0, Math.min(1, ((c[0] - a[0]) * dx + (c[1] - a[1]) * dy) / l)) : 0;
        if (Math.hypot(c[0] - a[0] - dx * t, c[1] - a[1] - dy * t) < d) return true;
      }
      return inside;
    });
  }

  nearestTaxi(p) {
    let best = null;
    for (const tw of this.taxiways) { const c = closestOnPoly(p, tw.pts); if (c && (!best || c.d < best.d)) best = { ...c, tw }; }
    return best;
  }

  addHold(p, tags) {
    const zf = this.zf;
    const near = this.nearestTaxi(p);
    if (!near || near.d > 30) return;
    const u = near.dir, v = [-u[1], u[0]];
    const width = Math.max(10, near.tw.width || 18);
    // which side is the runway? dashed lines face the runway
    let towards = 1, rwyName = '';
    let bestD = Infinity;
    for (const r of this.runways) {
      const c = closestOnPoly(p, [r.A, r.B]);
      if (c.d < bestD) { bestD = c.d; const to = [c.q[0] - p[0], c.q[1] - p[1]]; towards = (to[0] * u[0] + to[1] * u[1]) >= 0 ? 1 : -1; rwyName = `${r.le.id}-${r.he.id}`; }
    }
    const cat = tags.ref || '';
    // pattern A: two solid + two dashed lines (0.15 m lines, 0.15 m spacing)
    for (let k = 0; k < 4; k++) {
      const off = (k - 1.5) * 0.45 * towards;
      const c = [p[0] + u[0] * off, p[1] + u[1] * off];
      if (k < 2) rect(this.paint, c, v, width, 0.15 * 2, C.yellow, zf, 0.22);
      else for (let s = -width / 2; s < width / 2; s += 1.8) rect(this.paint, [c[0] + v[0] * (s + 0.45), c[1] + v[1] * (s + 0.45)], v, 0.9, 0.3, C.yellow, zf, 0.22);
    }
    // stop bar: red in-pavement lights every 3 m facing away from the runway
    const ids = [];
    for (let s = -width / 2 + 1.5; s <= width / 2 - 1.5; s += 3) {
      const q = [p[0] + v[0] * s - u[0] * towards * 0.6, p[1] + v[1] * s - u[1] * towards * 0.6];
      ids.push(this.lights.add(q[0], q[1], zf(q[0], q[1]) + 0.15, ...L.red, 0.22, STEADY, 0, -u[0] * towards, -u[1] * towards, 0, 0.3));
    }
    // runway guard lights (wig-wag)
    for (const s of [-1, 1]) {
      const q = [p[0] + v[0] * s * (width / 2 + 3), p[1] + v[1] * s * (width / 2 + 3)];
      this.lights.add(q[0], q[1], zf(q[0], q[1]) + 0.8, ...L.amber, 0.35, WIGWAG, s > 0 ? 0 : 1, -u[0] * towards, -u[1] * towards, 0, 0.3);
    }
    // mandatory instruction sign (white on red) on the left side
    const sp = [p[0] - v[0] * (width / 2 + 10) - u[0] * towards * 3, p[1] - v[1] * (width / 2 + 10) - u[1] * towards * 3];
    this.addSign(sp, Math.atan2(-u[1] * towards, -u[0] * towards) + Math.PI / 2, [{ text: rwyName || 'RWY', bg: '#c4141b', fg: '#ffffff' }, ...(cat ? [{ text: cat, bg: '#c4141b', fg: '#fff' }] : [])]);
    this.holds.push({ p, u, towards, stopBar: ids, rwyName });
  }

  addSign(p, angle, panels) {
    const z = this.z(p[0], p[1]);
    const text = panels.map(x => x.text).join(' ');
    const cv = document.createElement('canvas'); cv.width = 64 * Math.max(2, text.length) + 40; cv.height = 96;
    const g = cv.getContext('2d');
    let x = 0; const pw = cv.width / panels.length;
    for (const pnl of panels) {
      g.fillStyle = pnl.bg; g.fillRect(x, 0, pw, 96);
      if (pnl.border) { g.strokeStyle = pnl.border; g.lineWidth = 6; g.strokeRect(x + 8, 8, pw - 16, 80); }
      g.fillStyle = pnl.fg; g.font = 'bold 64px "Arial Narrow", Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(pnl.text, x + pw / 2, 52); x += pw;
    }
    const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
    const w = (cv.width / 96) * 1.0, h = 1.0;
    const box = new THREE.Mesh(new THREE.BoxGeometry(w, 0.3, h), [
      litMaterial({ color: 0x222222 }), litMaterial({ color: 0x222222 }),
      litMaterial({ map: tex, nightEmissive: 0x333333, nightIntensity: 0.0 }), litMaterial({ map: tex }),
      litMaterial({ color: 0x222222 }), litMaterial({ color: 0x222222 }),
    ]);
    // internally lit at night
    for (const k of [2, 3]) box.material[k].uniforms.uNightEmissive.value.set(0.04, 0.04, 0.04);
    box.position.set(p[0], p[1], z + 0.9); box.rotation.z = angle;
    this.group.add(box);
  }

  addWindsock(p) {
    const z = this.z(p[0], p[1]);
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.08, 6, 8).rotateX(Math.PI / 2).translate(0, 0, 3), litMaterial({ color: 0xdddddd, metal: 0.5 })));
    const cone = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.2, 3.6, 12, 5, true).rotateZ(-Math.PI / 2).translate(1.8, 0, 0), litMaterial({ color: 0xff5a00, side: THREE.DoubleSide, nightEmissive: 0x200800 }));
    cone.position.z = 5.8; g.add(cone);
    g.position.set(p[0], p[1], z);
    this.group.add(g);
    this.lights.add(p[0], p[1], z + 6.3, ...L.red, 0.3);
    this.windsocks.push({ g, cone });
  }

  addTower(p, tags = {}, ring = null) {
    if (this.tower) return;
    let estimated = false;
    if (!p) {
      // no tower mapped: place it beside the main terminal / runway (marked as estimated)
      estimated = true;
      const r = this.runways[0]; if (!r) return;
      const mid = [(r.A[0] + r.B[0]) / 2, (r.A[1] + r.B[1]) / 2];
      p = [mid[0] + r.v[0] * 450, mid[1] + r.v[1] * 450];
      if (this.terminals[0]) { const c = this.terminals[0].ring[0]; p = [c[0] + r.v[0] * 30, c[1] + r.v[1] * 30]; }
    }
    const height = parseFloat(tags.height) || (this.ap.type === 0 ? 60 : 32);
    const z = this.z(p[0], p[1]);
    const t = buildTower(height, this.ap);
    t.group.position.set(p[0], p[1], z);
    // face the runways
    const r = this.runways[0];
    if (r) { const mid = [(r.A[0] + r.B[0]) / 2, (r.A[1] + r.B[1]) / 2]; t.group.rotation.z = Math.atan2(mid[1] - p[1], mid[0] - p[0]); }
    this.group.add(t.group);
    this.lights.add(p[0], p[1], z + height + 5, ...L.red, 0.5, BEACON, 0.3);
    this.tower = { ...t, p, z, height, estimated, name: tags.name || '' };
  }

  buildFloodMasts() {
    const mat = litMaterial({ color: 0x9aa0a6, metal: 0.6, rough: 0.4 });
    const geo = new THREE.CylinderGeometry(0.25, 0.4, 25, 6).rotateX(Math.PI / 2).translate(0, 0, 12.5);
    const masts = this.floodlights.filter(f => f[3] === 1);
    if (!masts.length) return;
    const im = new THREE.InstancedMesh(geo, mat, masts.length);
    const m = new THREE.Matrix4();
    masts.forEach((f, i) => { m.makeTranslation(f[0], f[1], f[2] - 25); im.setMatrixAt(i, m); });
    im.frustumCulled = false;
    this.group.add(im);
    // light pools on the apron (visible from above at night)
    const pool = new TriBuf();
    for (const f of masts) disc(pool, [f[0], f[1]], 55, [1, 1, 1], this.zf, 0.25, 20);
    const mesh = new THREE.Mesh(pool.geometry(), new THREE.ShaderMaterial({
      vertexShader: `#include <common>
#include <logdepthbuf_pars_vertex>
varying vec3 vP; uniform float uBias; void main(){ vP = position; vec4 p = modelViewMatrix*vec4(position,1.); p.xyz *= 1.0 - 0.0013; gl_Position = projectionMatrix*p;
#include <logdepthbuf_vertex>
}`,
      fragmentShader: `#include <common>
#include <logdepthbuf_pars_fragment>
uniform float uNight; uniform vec2 uCenters[64]; uniform int uN; varying vec3 vP;
void main(){
#include <logdepthbuf_fragment>
 float a = 0.0; for (int i = 0; i < 64; i++) { if (i >= uN) break; vec2 d = vP.xy - uCenters[i]; a += exp(-dot(d,d) / 900.0); }
 gl_FragColor = vec4(vec3(1.0, 0.86, 0.62) * min(a, 1.4) * 0.09 * uNight, 1.0); }`,
      uniforms: { uNight: { value: 0 }, uCenters: { value: masts.slice(0, 64).map(f => new THREE.Vector2(f[0], f[1])) }, uN: { value: Math.min(64, masts.length) } },
      blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
    }));
    mesh.frustumCulled = false; mesh.renderOrder = 3;
    this.poolMesh = mesh; this.group.add(mesh);
  }

  inferJetways() {
    if (this.jetways.length || this.ap.type > 0) return;
    // stands whose nose point is within 45 m of a terminal facade get a bridge (marked inferred)
    for (const s of this.stands) {
      let best = null;
      for (const t of this.terminals) { const c = closestOnPoly(s.p, [...t.ring, t.ring[0]]); if (c && (!best || c.d < best.d)) best = { ...c, t }; }
      if (best && best.d < 45 && best.d > 4) this.jetways.push({ pts: [best.q, s.p], osm: false, stand: s });
    }
  }
  buildJetways() {
    const mat = litMaterial({ color: 0xb8bec6, rough: 0.5, metal: 0.4, nightEmissive: 0x0a0d12 });
    const glass = litMaterial({ color: 0x223344, rough: 0.1, metal: 0.3, nightEmissive: 0x2a3a55, nightIntensity: 1 });
    for (const j of this.jetways) {
      const a = j.pts[0], b = j.pts[j.pts.length - 1];
      const z = this.z(a[0], a[1]) + 4.2;
      const g = new THREE.Group();
      const rot = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.2, 4, 12).rotateX(Math.PI / 2), mat);
      g.add(rot);
      const tunnel = new THREE.Mesh(new THREE.BoxGeometry(1, 2.8, 3.1).translate(0.5, 0, 0), mat);
      const cab = new THREE.Mesh(new THREE.BoxGeometry(3.2, 3.6, 3.4), glass);
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 4).translate(0, 0, -2.6), mat);
      g.add(tunnel, cab, leg);
      g.position.set(a[0], a[1], z);
      this.group.add(g);
      if (!j.stand) { let best = null; for (const s of this.stands) { const d = Math.hypot(s.p[0] - b[0], s.p[1] - b[1]); if (d < 50 && (!best || d < best.d)) best = { d, s }; } j.stand = best?.s; }
      j.obj = { g, tunnel, cab, leg, base: a, z, restLen: Math.max(8, Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.6), cur: null };
      this.setJetway(j, null);
      this.lights.add(a[0], a[1], z + 2.6, ...L.amber, 0.25, BEACON, Math.random());
    }
  }
  // target: local [e, n] of the aircraft door or null for parked
  setJetway(j, target, dt = 1) {
    const o = j.obj; if (!o) return;
    const a = o.base;
    let goal;
    if (target) goal = target;
    else {
      const b = j.pts[j.pts.length - 1], d = [b[0] - a[0], b[1] - a[1]], Ld = Math.hypot(...d) || 1;
      goal = [a[0] + d[0] / Ld * o.restLen, a[1] + d[1] / Ld * o.restLen];
    }
    if (!o.cur) o.cur = [...goal];
    const k = Math.min(1, dt * 0.25);
    o.cur[0] += (goal[0] - o.cur[0]) * k; o.cur[1] += (goal[1] - o.cur[1]) * k;
    const dx = o.cur[0] - a[0], dy = o.cur[1] - a[1], len = Math.max(3, Math.hypot(dx, dy));
    const ang = Math.atan2(dy, dx);
    o.tunnel.scale.x = len - 1.6; o.tunnel.rotation.z = ang; o.tunnel.position.set(0, 0, 0);
    o.cab.position.set(Math.cos(ang) * len, Math.sin(ang) * len, 0); o.cab.rotation.z = ang;
    o.leg.position.set(Math.cos(ang) * (len - 2), Math.sin(ang) * (len - 2), 0);
    j.docked = !!target && Math.hypot(goal[0] - o.cur[0], goal[1] - o.cur[1]) < 1;
  }

  dispose() {
    this.group.traverse(o => { o.geometry?.dispose?.(); const m = o.material; if (m) (Array.isArray(m) ? m : [m]).forEach(x => { x.uniforms?.uMap?.value?.dispose?.(); x.dispose(); }); });
  }
}
