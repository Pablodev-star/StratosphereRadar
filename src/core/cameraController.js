// Globe camera: orbit around a geodetic target (Google-Earth style grab-pan, tilt, twist, zoom to
// cursor, inertia) plus attached/free-look modes for tower, ground, cockpit and wing views.
import * as THREE from 'three';
import { geodeticToEcef, ecefToGeodetic, enuMatrix, DEG, WGS84_A, WGS84_B } from './geo.js';

const tmpV = new THREE.Vector3(), tmpV2 = new THREE.Vector3(), tmpM = new THREE.Matrix4();

export class CameraController {
  constructor(camera, dom, globe) {
    this.camera = camera; this.dom = dom; this.globe = globe;
    this.target = { lat: 40.4168, lon: -3.7038, h: 0 };
    this.range = 2.2e7; this.heading = 0; this.tilt = 0;
    this.mode = 'orbit'; // orbit | follow | free
    this.follow = null;   // () => {lat, lon, h, heading}
    this.free = null;     // { pos: Vector3, yaw, pitch, frame: () => Matrix4? }
    this.vel = { pan: new THREE.Vector2(), rot: new THREE.Vector2(), zoom: 0 };
    this.anim = null;
    this.pointers = new Map();
    this.onUserInput = new Set();
    this.minClearance = 3;
    this.bind();
  }

  // ---------------------------------------------------------------- helpers
  rayFromScreen(x, y) {
    const r = this.dom.getBoundingClientRect();
    const ndc = new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    const ray = new THREE.Ray();
    ray.origin.copy(this.camera.position);
    ray.direction.set(ndc.x, ndc.y, 0.5).unproject(this.camera).sub(this.camera.position).normalize();
    return ray;
  }
  // intersection with ellipsoid inflated by h
  pickEllipsoid(ray, h = 0) {
    const a = WGS84_A + h, b = WGS84_B + h;
    const o = ray.origin, d = ray.direction;
    const ox = o.x / a, oy = o.y / a, oz = o.z / b, dx = d.x / a, dy = d.y / a, dz = d.z / b;
    const A = dx * dx + dy * dy + dz * dz, B = 2 * (ox * dx + oy * dy + oz * dz), C = ox * ox + oy * oy + oz * oz - 1;
    const disc = B * B - 4 * A * C;
    if (disc < 0) return null;
    const t = (-B - Math.sqrt(disc)) / (2 * A);
    if (t < 0) return null;
    return o.clone().addScaledVector(d, t);
  }
  pickSurface(x, y) { return this.pickEllipsoid(this.rayFromScreen(x, y), this.target.h); }

  // ---------------------------------------------------------------- input
  bind() {
    const el = this.dom;
    el.addEventListener('contextmenu', e => e.preventDefault());
    el.addEventListener('pointerdown', e => this.onDown(e));
    window.addEventListener('pointermove', e => this.onMove(e));
    window.addEventListener('pointerup', e => this.onUp(e));
    window.addEventListener('pointercancel', e => this.onUp(e));
    el.addEventListener('wheel', e => { e.preventDefault(); this.zoomAt(e.clientX, e.clientY, Math.exp(Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY), 120) * 0.0022)); this.userInput(); }, { passive: false });
    window.addEventListener('keydown', e => this.onKey(e));
  }
  userInput() { this.anim = null; for (const f of this.onUserInput) f(); }
  onDown(e) {
    this.dom.setPointerCapture?.(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button, sx: e.clientX, sy: e.clientY, t: performance.now() });
    this.vel.pan.set(0, 0); this.vel.rot.set(0, 0);
    if (this.pointers.size === 1) {
      this.grab = this.mode !== 'free' ? this.pickSurface(e.clientX, e.clientY) : null;
      this.rotating = e.button === 2 || e.button === 1 || e.ctrlKey || e.shiftKey || this.mode === 'free';
    }
    if (this.pointers.size === 2) { this.pinch = this.pinchState(); this.grab = null; }
    this.userInput();
  }
  pinchState() {
    const [a, b] = [...this.pointers.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y), ang: Math.atan2(b.y - a.y, b.x - a.x), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
  }
  onMove(e) {
    const p = this.pointers.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (this.pointers.size === 2) {
      const s = this.pinchState(), o = this.pinch;
      if (o.d > 0 && s.d > 0) this.zoomAt(s.cx, s.cy, o.d / s.d);
      let da = s.ang - o.ang; if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI;
      this.heading -= da / DEG;
      this.tilt = THREE.MathUtils.clamp(this.tilt - (s.cy - o.cy) * 0.25, 0, this.maxTilt());
      this.pinch = s; return;
    }
    if (this.rotating) {
      if (this.mode === 'free' && this.free) { this.free.yaw += dx * 0.18; this.free.pitch = THREE.MathUtils.clamp(this.free.pitch - dy * 0.18, -85, 85); return; }
      this.heading += dx * 0.25; this.tilt = THREE.MathUtils.clamp(this.tilt - dy * 0.2, 0, this.maxTilt());
      this.vel.rot.set(dx * 0.25, -dy * 0.2);
    } else this.panTo(e.clientX, e.clientY, dx, dy);
  }
  onUp(e) {
    const p = this.pointers.get(e.pointerId);
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    if (this.pointers.size === 1) { const q = [...this.pointers.values()][0]; this.grab = this.pickSurface(q.x, q.y); }
    if (p && Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < 6 && performance.now() - p.t < 400) this.onTap?.(e.clientX, e.clientY, e);
  }
  onKey(e) {
    if (e.target.closest?.('input,textarea')) return;
    const k = e.key.toLowerCase();
    if (k === 'q') this.heading -= 5; if (k === 'e') this.heading += 5;
    if (k === 'w') this.tilt = Math.min(this.maxTilt(), this.tilt + 3); if (k === 's') this.tilt = Math.max(0, this.tilt - 3);
    if (k === '+' || k === '=') this.range *= 0.8; if (k === '-') this.range *= 1.25;
  }
  maxTilt() { return this.range < 30000 ? 92 : this.range < 3e5 ? 80 : 60; }

  panTo(x, y, dx, dy) {
    if (this.mode === 'follow') { this.heading += dx * 0.25; this.tilt = THREE.MathUtils.clamp(this.tilt - dy * 0.2, 0, this.maxTilt()); return; }
    const p1 = this.pickSurface(x, y);
    if (this.grab && p1) {
      const q = new THREE.Quaternion().setFromUnitVectors(p1.clone().normalize(), this.grab.clone().normalize());
      const t = geodeticToEcef(this.target.lat, this.target.lon, this.target.h).applyQuaternion(q);
      const g = ecefToGeodetic(t);
      const dLat = g.lat - this.target.lat, dLon = ((g.lon - this.target.lon + 540) % 360) - 180;
      this.target.lat = THREE.MathUtils.clamp(g.lat, -89.5, 89.5); this.target.lon = ((g.lon + 540) % 360) - 180;
      this.vel.pan.set(dLat, dLon);
    } else {
      const k = this.range / 6e6 * 0.3;
      const h = this.heading * DEG;
      const dLat = (dy * Math.cos(h) + dx * Math.sin(h)) * k, dLon = (-dx * Math.cos(h) + dy * Math.sin(h)) * k / Math.max(0.2, Math.cos(this.target.lat * DEG));
      this.target.lat = THREE.MathUtils.clamp(this.target.lat + dLat, -89.5, 89.5); this.target.lon += dLon;
      this.vel.pan.set(dLat, dLon);
    }
  }

  zoomAt(x, y, factor) {
    if (this.mode === 'free' && this.free) { this.free.fov = THREE.MathUtils.clamp((this.free.fov ?? 60) * factor, 8, 90); return; }
    const old = this.range;
    this.range = THREE.MathUtils.clamp(this.range * factor, 4, 4.5e7);
    if (this.mode === 'follow') return;
    // move target towards the cursor point when zooming in
    const p = this.pickSurface(x, y);
    if (p && factor < 1) {
      const g = ecefToGeodetic(p);
      const f = 1 - this.range / old;
      let dLon = ((g.lon - this.target.lon + 540) % 360) - 180;
      this.target.lat += (g.lat - this.target.lat) * f;
      this.target.lon += dLon * f;
    }
  }

  // ---------------------------------------------------------------- programmatic
  flyTo({ lat, lon, h = null, range, heading, tilt }, duration = 3.0) {
    this.mode = 'orbit'; this.follow = null; this.free = null;
    const from = { lat: this.target.lat, lon: this.target.lon, range: this.range, heading: this.heading, tilt: this.tilt };
    const to = { lat, lon, range: range ?? this.range, heading: heading ?? this.heading, tilt: tilt ?? this.tilt };
    let dl = ((to.lon - from.lon + 540) % 360) - 180; to.lon = from.lon + dl;
    let dh = ((to.heading - from.heading + 540) % 360) - 180; to.heading = from.heading + dh;
    const dist = Math.hypot(to.lat - from.lat, dl * Math.cos(lat * DEG)) * 111000;
    const peak = Math.max(from.range, to.range, Math.min(2e7, dist * 1.2));
    this.anim = { t: 0, duration, from, to, peak };
  }
  setFollow(getter, opts = {}) {
    this.anim = null; this.mode = 'follow'; this.follow = getter; this.free = null;
    if (opts.range) this.range = opts.range; if (opts.tilt != null) this.tilt = opts.tilt;
  }
  setFree(opts) { // { getPose: () => ({pos: Vector3 ecef, quat?: Quaternion, lat, lon}), yaw, pitch, fov }
    this.anim = null; this.mode = 'free'; this.follow = null;
    this.free = { yaw: opts.yaw ?? 0, pitch: opts.pitch ?? 0, fov: opts.fov ?? 60, getPose: opts.getPose, kind: opts.kind };
  }
  exitSpecial() {
    if (this.mode === 'free' && this.free) {
      const g = ecefToGeodetic(this.camera.position);
      this.target = { lat: g.lat, lon: g.lon, h: this.globe.heightAt(g.lat, g.lon) ?? 0 };
      this.range = 1500; this.tilt = 60;
    }
    this.mode = 'orbit'; this.follow = null; this.free = null; this.camera.fov = 50;
  }

  // ---------------------------------------------------------------- per frame
  update(dt) {
    const cam = this.camera;
    if (this.anim) {
      const a = this.anim; a.t += dt / a.duration;
      const t = Math.min(1, a.t), s = t * t * (3 - 2 * t);
      this.target.lat = a.from.lat + (a.to.lat - a.from.lat) * s;
      this.target.lon = a.from.lon + (a.to.lon - a.from.lon) * s;
      const lr = Math.log(a.from.range) * (1 - s) + Math.log(a.to.range) * s;
      const bump = Math.sin(Math.PI * s) * Math.max(0, Math.log(a.peak) - Math.max(Math.log(a.from.range), Math.log(a.to.range)));
      this.range = Math.exp(lr + bump);
      this.heading = a.from.heading + (a.to.heading - a.from.heading) * s;
      this.tilt = a.from.tilt + (a.to.tilt - a.from.tilt) * s;
      if (t >= 1) this.anim = null;
    } else if (!this.pointers.size) {
      // inertia
      const k = Math.exp(-dt * 6);
      if (this.vel.pan.lengthSq() > 1e-14 && this.mode === 'orbit') { this.target.lat = THREE.MathUtils.clamp(this.target.lat + this.vel.pan.x * k * 0.5, -89.5, 89.5); this.target.lon += this.vel.pan.y * k * 0.5; }
      this.vel.pan.multiplyScalar(k);
      if (this.vel.rot.lengthSq() > 1e-6) { this.heading += this.vel.rot.x * k * 0.3; this.tilt = THREE.MathUtils.clamp(this.tilt + this.vel.rot.y * k * 0.3, 0, this.maxTilt()); }
      this.vel.rot.multiplyScalar(k);
    }
    this.target.lon = ((this.target.lon + 540) % 360) - 180;

    if (this.mode === 'free' && this.free) {
      const pose = this.free.getPose();
      cam.position.copy(pose.pos);
      const enu = enuMatrix(pose.lat, pose.lon, tmpM);
      const e = new THREE.Vector3(), n = new THREE.Vector3(), u = new THREE.Vector3();
      enu.extractBasis(e, n, u);
      const base = new THREE.Matrix4().makeBasis(e, u, n.clone().negate());
      const q = new THREE.Quaternion().setFromRotationMatrix(base);
      if (pose.quat) q.copy(pose.quat);
      const look = new THREE.Quaternion().setFromEuler(new THREE.Euler(this.free.pitch * DEG, -this.free.yaw * DEG, 0, 'YXZ'));
      cam.quaternion.copy(q).multiply(look);
      cam.fov = this.free.fov; cam.near = 0.05;
      cam.updateProjectionMatrix(); cam.updateMatrixWorld();
      return;
    }

    if (this.mode === 'follow' && this.follow) {
      const f = this.follow();
      if (f) { this.target.lat = f.lat; this.target.lon = f.lon; this.target.h = f.h; }
    } else {
      const th = this.globe.heightAt(this.target.lat, this.target.lon);
      if (th != null) this.target.h += (th - this.target.h) * Math.min(1, dt * 4);
    }

    const T = geodeticToEcef(this.target.lat, this.target.lon, this.target.h);
    const enu = enuMatrix(this.target.lat, this.target.lon, tmpM);
    const e = new THREE.Vector3(), n = new THREE.Vector3(), u = new THREE.Vector3();
    enu.extractBasis(e, n, u);
    const h = this.heading * DEG, tl = Math.min(this.tilt, 89.9) * DEG;
    const fwd = n.clone().multiplyScalar(Math.cos(h)).addScaledVector(e, Math.sin(h)); // horizontal look dir
    const off = fwd.clone().multiplyScalar(-Math.sin(tl) * this.range).addScaledVector(u, Math.cos(tl) * this.range);
    const P = T.clone().add(off);
    // keep above terrain
    const g = ecefToGeodetic(P);
    const ground = this.globe.heightAt(g.lat, g.lon) ?? 0;
    if (g.h < ground + this.minClearance) P.addScaledVector(u, ground + this.minClearance - g.h);
    cam.position.copy(P);
    const upv = this.tilt < 1 ? fwd : u;
    tmpM.lookAt(P, T, upv);
    cam.quaternion.setFromRotationMatrix(tmpM);
    if (this.tilt > 89.9) { // look above the horizon when standing on the ground
      const extra = (this.tilt - 89.9) * DEG;
      cam.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), extra));
    }
    const alt = Math.max(1, g.h - ground);
    cam.near = THREE.MathUtils.clamp(alt * 0.02, 0.1, 2000);
    cam.fov = 50;
    cam.updateProjectionMatrix(); cam.updateMatrixWorld();
  }

  get altitude() { return ecefToGeodetic(this.camera.position).h; }
}
