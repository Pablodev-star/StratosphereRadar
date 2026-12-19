// Live traffic system: data ingestion, per-frame dead reckoning, 2D radar icons, 3D aircraft with
// real lighting conventions (nav, anti-collision beacon, strobes, landing/taxi/logo lights),
// labels, selection and jet blast.
import * as THREE from 'three';
import { TrafficFeed } from './feed.js';
import { TrafficStore } from './traffic.js';
import { buildIconAtlas, ICONS } from './icons.js';
import { IconLayer, projectPoint } from '../render/iconLayer.js';
import { buildAircraft } from './aircraftModel.js';
import { LightField, STEADY, STROBE, BEACON } from '../render/lightField.js';
import { geodeticToEcef, placeObject, DEG, FT } from '../core/geo.js';
import { JetBlast, thrustState } from './jetblast.js';

const tmp = new THREE.Vector3(), tmp2 = new THREE.Vector3();

function altColor(ftAlt, ground) {
  if (ground) return [0.62, 0.66, 0.72];
  const stops = [[0, [1.0, 0.55, 0.1]], [2000, [1.0, 0.8, 0.1]], [6000, [0.75, 0.95, 0.15]], [12000, [0.2, 0.9, 0.45]], [20000, [0.15, 0.8, 0.95]], [30000, [0.35, 0.55, 1.0]], [40000, [0.85, 0.35, 1.0]]];
  for (let i = 1; i < stops.length; i++) if (ftAlt < stops[i][0]) {
    const [a0, c0] = stops[i - 1], [a1, c1] = stops[i], t = (ftAlt - a0) / (a1 - a0);
    return c0.map((v, k) => v + (c1[k] - v) * t);
  }
  return stops[stops.length - 1][1];
}

export class TrafficSystem {
  constructor(app) {
    this.app = app;
    this.store = new TrafficStore();
    this.feed = new TrafficFeed((list, kind, region) => this.store.ingest(list, kind, region));
    this.icons = new IconLayer(buildIconAtlas(), ICONS.length, 8192);
    this.models = new Map(); // hex -> group
    this.selected = null; this.hovered = null;
    this.screen = []; // [{a, x, y}]
    this.maxModels = app.engine.mobile ? 24 : 60;
    this.model3DRange = 28000;
    this.showIcons = true;
    this.labels = new Map();
    this.labelRoot = document.createElement('div'); this.labelRoot.className = 'labels';
    document.body.appendChild(this.labelRoot);
    this.trailLine = null;
  }
  init(engine) {
    this.engine = engine;
    this.group = new THREE.Group(); this.group.name = 'aircraft';
    engine.scene.add(this.group);
    this.lights = new LightField(2048, { dynamic: true });
    engine.scene.add(this.lights.mesh);
    this.jetblast = new JetBlast(engine.scene);
    this.app.overlay.scene.add(this.icons.mesh);
    this.store.qnhAt = (lat, lon) => this.app.weather?.qnhAt?.(lat, lon);
  }

  groundHeight(lat, lon) { return this.app.airports?.surfaceHeight?.(lat, lon) ?? this.engine.globe.heightAt(lat, lon); }

  update(f, engine) {
    const cam = engine.camera;
    const c = engine.controls;
    // tell the feed what we look at
    const viewRadius = Math.min(4.6e5, Math.max(30000, c.range * (c.mode === 'free' ? 0.3 : 1.2)));
    const tgt = c.mode === 'free' ? f.camGeo : c.target;
    this.feed.setView(tgt.lat, tgt.lon, c.range > 1.5e6 ? c.range : viewRadius);

    const ms = Date.now();
    const W = this.app.overlay.w, H = this.app.overlay.h;
    this.icons.begin(); this.screen.length = 0;
    const camPos = cam.position;
    const near = [];
    const many = this.store.size > 2500;
    const frameNo = engine.pipeline.time | 0;
    let k = 0;
    for (const a of this.store.values()) {
      k++;
      // stagger far-away updates for very large global sets
      if (!many || k % 3 === (engine.globe.frame % 3) || a === this.selected || a._near) a.update(ms, f.dt * (many ? 3 : 1), (la, lo) => this.groundHeight(la, lo));
      const s = a.state;
      if (a.stand?.ll && s.ground) { // parked at a mapped stand: remove GNSS jitter/offset
        const k = Math.min(1, f.dt * 2);
        a._snap = (a._snap ?? 0) + (1 - (a._snap ?? 0)) * k;
        s.lat += (a.stand.ll[0] - s.lat) * a._snap; s.lon += (a.stand.ll[1] - s.lon) * a._snap;
        let dh = ((a.stand.heading - s.track + 540) % 360) - 180; s.track = (s.track + dh * a._snap + 360) % 360;
      } else a._snap = 0;
      a.pos = geodeticToEcef(s.lat, s.lon, s.h + (s.ground ? 0 : 0), a.pos || new THREE.Vector3());
      const dist = a.pos.distanceTo(camPos);
      a._near = dist < this.model3DRange;
      if (a._near) near.push([dist, a]);
      if (!this.showIcons && a !== this.selected) continue;
      const p = projectPoint(a.pos, cam, W, H, a._scr || (a._scr = {}));
      if (!p || p.x < -40 || p.y < -40 || p.x > W + 40 || p.y > H + 40) { a._vis = false; continue; }
      a._vis = true;
      // screen heading
      const dn = 50 + dist * 0.01;
      tmp.copy(geodeticToEcef(s.lat + Math.cos(s.track * DEG) * dn / 111000, s.lon + Math.sin(s.track * DEG) * dn / (111000 * Math.cos(s.lat * DEG)), s.h, tmp2));
      const q = projectPoint(tmp, cam, W, H, {}, false);
      const rot = q ? Math.atan2(q.y - p.y, q.x - p.x) - Math.PI / 2 : 0;
      // hide icon when the real 3D model is big enough on screen
      const realPx = (a.info.len / dist) * (H / (2 * Math.tan(cam.fov * DEG / 2)));
      a._modelVisible = realPx > 14 && a._near;
      this.screen.push(a);
      // the followed aircraft's model is the subject of the view: no icon on top of it
      if (a._modelVisible && (a !== this.selected || this.engine.controls.mode !== 'orbit')) continue;
      const sel = a === this.selected;
      const col = sel ? [1, 1, 1] : a.emergency || ['7500', '7600', '7700'].includes(a.squawk) ? [1, 0.15, 0.2] : altColor((s.h || 0) / FT, s.ground);
      const base = a.icon === 'wide' || a.icon === 'quad' ? 30 : a.icon === 'light' || a.icon === 'heli' || a.icon === 'glider' ? 20 : 25;
      const size = (sel ? base * 1.25 : base) * (engine.mobile ? 1.1 : 1);
      this.icons.push(p.x, p.y, size, rot, col[0], col[1], col[2], a._modelVisible ? 0.45 : 1, ICONS.indexOf(a.icon));
    }
    this.icons.end();
    // 3D models for the nearest aircraft
    near.sort((x, y) => x[0] - y[0]);
    const want = new Set(near.slice(0, this.maxModels).map(x => x[1].hex));
    if (this.selected && this.selected._near) want.add(this.selected.hex);
    for (const [hex, m] of this.models) if (!want.has(hex)) { this.group.remove(m); this.models.delete(hex); }
    this.lights.clear();
    this.lights.mesh.position.copy(camPos);
    const sunEl = Math.asin(Math.max(-1, Math.min(1, f.sunDir.dot(tmp.copy(camPos).normalize())))) / DEG;
    const night = sunEl < -2;
    this.jetblast.begin(f.time, 0.02 + f.sunI * 0.09 * THREE.MathUtils.clamp((sunEl + 6) / 30, 0, 1));
    for (const hex of want) {
      const a = this.store.get(hex); if (!a) continue;
      let m = this.models.get(hex);
      if (!m) { m = buildAircraft(a.info, (a.callsign || '').slice(0, 3)); this.models.set(hex, m); this.group.add(m); }
      const s = a.state;
      const gearH = m.userData.dims.gearH || 1;
      placeObject(m, s.lat, s.lon, s.h + (s.ground ? gearH : 0), s.track, s.pitch / DEG, s.roll / DEG);
      m.updateMatrixWorld(true);
      const gear = m.getObjectByName('gear');
      if (gear) gear.visible = s.ground || (s.agl != null && s.agl < 900 && s.vs < 2);
      m.traverse(o => { if (o.userData.spin) o.rotation.y += f.dt * o.userData.spin; });
      this.addAircraftLights(a, m, s, night, camPos, f.time);
      this.jetblast.add(m, a.info, thrustState(a, s));
    }
    this.jetblast.end();
    // lights for farther aircraft at night: nav + strobes visible as points in the sky
    if (night) for (const a of this.store.values()) {
      if (this.models.has(a.hex) || !a.pos) continue;
      const d = a.pos.distanceTo(camPos);
      if (d > 120000 || !a._vis) continue;
      const ph = (parseInt(a.hex, 16) % 1000) / 1000;
      const o = tmp.copy(a.pos).sub(camPos);
      this.lights.add(o.x, o.y, o.z, 30, 3, 2.5, 0.6, BEACON, ph);
      if (!a.state.ground) this.lights.add(o.x, o.y, o.z, 140, 140, 150, 0.5, STROBE, ph * 1.2);
    }
    this.lights.commit();
    this.updateLabels(cam, W, H);
    this.updateTrail();
  }

  addAircraftLights(a, m, s, night, camPos, time) {
    const d = m.userData.dims; if (!d) return;
    const L = this.lights;
    const ph = (parseInt(a.hex, 16) % 997) / 997;
    const add = (lx, ly, lz, r, g, b, size, mode = STEADY, phase = ph, dir = null, cone = 0) => {
      tmp.set(lx, ly, lz).applyMatrix4(m.matrixWorld).sub(camPos);
      let dx = 0, dy = 0, dz = 0;
      if (dir) { tmp2.set(...dir).transformDirection(m.matrixWorld); dx = tmp2.x; dy = tmp2.y; dz = tmp2.z; }
      L.add(tmp.x, tmp.y, tmp.z, r, g, b, size, mode, phase, dx, dy, dz, cone);
    };
    const span = (d.span || 10) / 2, sw = Math.tan((d.sweep || 0) * DEG) * (d.semi || span);
    const tipZ = (d.wingZ || 0) + sw + (d.rootChord || 2) * 0.2, tipY = (d.wingY || 0) + Math.tan(5 * DEG) * span;
    const k = night ? 1 : 0.35;
    // navigation lights: red port (left, -X), green starboard (+X), white tail
    add(-span, tipY, tipZ, 30 * k, 1.2 * k, 0.8 * k, 0.35, STEADY, ph, [-1, 0, 0], 0.0);
    add(span, tipY, tipZ, 1 * k, 30 * k, 8 * k, 0.35, STEADY, ph, [1, 0, 0], 0.0);
    add(0, d.R * 0.3, d.len / 2, 25 * k, 25 * k, 25 * k, 0.3);
    const running = !s.ground || s.gs > 0.5 || s.phase === 'pushback';
    // anti-collision red beacons (top/bottom), on whenever engines run
    if (running) {
      add(0, d.R * 1.02, -d.len * 0.05, 60, 3, 1.5, 0.35, BEACON, ph);
      add(0, -d.R * 1.02, d.len * 0.08, 60, 3, 1.5, 0.35, BEACON, ph + 0.5);
    }
    // white wingtip strobes: on the runway and airborne
    if (!s.ground || s.phase === 'takeoff' || s.phase === 'runway' || s.phase === 'landing') {
      add(-span, tipY, tipZ + 0.3, 400, 400, 420, 0.4, STROBE, ph);
      add(span, tipY, tipZ + 0.3, 400, 400, 420, 0.4, STROBE, ph);
      add(0, d.R * 0.3, d.len / 2 + 0.2, 300, 300, 320, 0.35, STROBE, ph + 0.6);
    }
    // landing lights below 10,000 ft and on the take-off/landing roll, taxi light when taxiing
    const lowAlt = !s.ground && s.h != null && s.h < 3050;
    if (lowAlt || s.phase === 'takeoff' || s.phase === 'landing' || s.phase === 'runway') {
      for (const sx of [-1, 1]) add(sx * d.R * 1.8, (d.wingY || 0), (d.wingZ || 0) + 0.5, 900, 860, 780, 0.6, STEADY, ph, [0, -0.08, -1], 0.75);
    } else if (s.phase === 'taxi') add(0, -d.R * 0.8, -d.len * 0.38, 500, 480, 430, 0.4, STEADY, ph, [0, -0.1, -1], 0.6);
    // logo lights at night illuminate the fin
    if (night && (s.ground || lowAlt)) for (const sx of [-1, 1]) add(sx * d.R * 3, d.R * 1.5, d.len * 0.35, 30, 30, 28, 0.5);
  }

  // ------------------------------------------------------------------ labels
  updateLabels(cam, W, H) {
    const show = [];
    if (this.selected?._vis && !(this.selected._modelVisible && this.engine.controls.mode !== 'orbit')) show.push(this.selected);
    if (this.hovered?._vis && this.hovered !== this.selected) show.push(this.hovered);
    // label nearby aircraft when zoomed in
    if (this.engine.controls.range < 120000) {
      const following = this.engine.controls.mode !== 'orbit';
      const vis = this.screen.filter(a => a._vis && a.callsign && !(following && a._modelVisible && a === this.selected)).sort((x, y) => x._scr.d - y._scr.d).slice(0, 14);
      for (const a of vis) if (!show.includes(a)) show.push(a);
    }
    const keep = new Set();
    const boxes = [];
    for (const a of show) {
      // simple label decluttering: skip labels that would overlap an earlier (higher priority) one
      const bx = a._scr.x + 16, by = H - a._scr.y - 10;
      if (a !== this.selected && boxes.some(b => Math.abs(b[0] - bx) < 150 && Math.abs(b[1] - by) < 24)) continue;
      boxes.push([bx, by]);
      let el = this.labels.get(a.hex);
      if (!el) { el = document.createElement('div'); el.className = 'ac-label'; this.labelRoot.appendChild(el); this.labels.set(a.hex, el); }
      keep.add(a.hex);
      const s = a.state;
      const alt = s.ground ? 'GND' : 'FL' + String(Math.round((s.h || 0) / FT / 100)).padStart(3, '0');
      const txt = `<b>${a.callsign || a.reg || a.hex.toUpperCase()}</b><span>${a.type || ''} · ${alt} · ${Math.round(s.gs / 0.514444)}kt</span>`;
      if (el._t !== txt) { el.innerHTML = txt; el._t = txt; }
      el.classList.toggle('sel', a === this.selected);
      el.style.transform = `translate(${a._scr.x + 16}px, ${H - a._scr.y - 10}px)`;
    }
    for (const [hex, el] of this.labels) if (!keep.has(hex)) { el.remove(); this.labels.delete(hex); }
  }

  updateTrail() {
    const a = this.selected;
    if (!a) { if (this.trailLine) this.trailLine.visible = false; return; }
    const pts = a.history.filter(h => h.lat != null);
    if (pts.length < 2) return;
    const origin = geodeticToEcef(pts[0].lat, pts[0].lon, 0);
    if (!this.trailLine) {
      this.trailLine = new THREE.Line(new THREE.BufferGeometry(), new THREE.ShaderMaterial({
        vertexShader: `#include <common>
#include <logdepthbuf_pars_vertex>
void main(){ gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.);
#include <logdepthbuf_vertex>
}`, fragmentShader: `#include <common>
#include <logdepthbuf_pars_fragment>
uniform vec3 uC; void main(){
#include <logdepthbuf_fragment>
gl_FragColor=vec4(uC,1.);}`, uniforms: { uC: { value: new THREE.Vector3(8, 6, 1) } }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      }));
      this.trailLine.frustumCulled = false; this.group.add(this.trailLine);
    }
    const arr = [];
    for (const h of pts) { const p = geodeticToEcef(h.lat, h.lon, h.alt ?? (this.groundHeight(h.lat, h.lon) ?? 0) + 2); arr.push(p.x - origin.x, p.y - origin.y, p.z - origin.z); }
    const p = a.pos; arr.push(p.x - origin.x, p.y - origin.y, p.z - origin.z);
    this.trailLine.geometry.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    this.trailLine.position.copy(origin); this.trailLine.visible = true;
    this.trailLine.material.uniforms.uC.value.setScalar(0.02 + this.engine.frame.sunI * 0.05).multiply(new THREE.Vector3(1, 0.8, 0.2));
  }

  // ------------------------------------------------------------------ picking
  pick(x, y) {
    const H = this.app.overlay.h;
    let best = null, bd = 22 * 22;
    for (const a of this.screen) {
      if (!a._vis) continue;
      const dx = a._scr.x - x, dy = a._scr.y - (H - y);
      const d = dx * dx + dy * dy;
      if (d < bd) { bd = d; best = a; }
    }
    return best;
  }
  select(a) { this.selected = a; }
}
