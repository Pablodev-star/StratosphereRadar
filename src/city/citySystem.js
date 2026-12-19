// The city around the camera, built from real OpenStreetMap data (OpenFreeMap vector tiles):
//  - night lights on every globe tile with the real shapes of streets, buildings, towns and airports
//  - 3D buildings (OSM heights/colours) with lit windows at night
//  - roads draped on the terrain with markings, street lamps along them (real lights at night)
//  - trees in woods and parks (seasonal), cars driving the road network with head/brake/turn lights
//  - aeroway fallback for airports when Overpass is unavailable
import * as THREE from 'three';
import { enuMatrix, geodeticToEcef, haversine, DEG, lonToTileX, latToTileY, tileToLat, tileToLon } from '../core/geo.js';
import { litMaterial } from '../render/litMaterial.js';
import { LightField, STEADY, BLINK } from '../render/lightField.js';
import { terrainShared, BLANK_TEXTURE } from '../globe/terrainMaterial.js';
import { clock } from '../core/clock.js';

const CITY_Z = 14;
const LEFT_TRAFFIC = [ // rough boxes [lat0, lon0, lat1, lon1] of left-hand traffic countries
  [49.8, -8.7, 60.9, 1.8], [51.4, -10.6, 55.4, -5.9], [24, 122.9, 45.6, 146], [-44, 112, -10, 154], [-47.5, 166, -34, 179], [6, 68, 35.5, 97.5],
  [-35, 16, -22, 33], [-1.5, 29.5, 5, 42], [-11.8, 29, -1, 40.5], [-1.5, 100, 7.5, 119.5], [-11, 95, 6, 141], [5.7, 79.5, 9.9, 82], [13.5, -62, 18.5, -59.5],
];
const isLeftTraffic = (lat, lon) => LEFT_TRAFFIC.some(b => lat > b[0] && lat < b[2] && lon > b[1] && lon < b[3]);

// --------------------------------------------------------------------------- shared geometry
function mergeGeoms(parts) {
  const geoms = parts.map(([g, col]) => {
    g = g.index ? g.toNonIndexed() : g;
    const n = g.attributes.position.count, c = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) c.set(col, i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(c, 3));
    g.deleteAttribute('uv');
    return g;
  });
  let total = 0; for (const g of geoms) total += g.attributes.position.count;
  const out = new THREE.BufferGeometry();
  for (const [name, size] of [['position', 3], ['normal', 3], ['color', 3]]) {
    const a = new Float32Array(total * size); let o = 0;
    for (const g of geoms) { a.set(g.attributes[name].array, o); o += g.attributes[name].array.length; }
    out.setAttribute(name, new THREE.BufferAttribute(a, size));
  }
  return out;
}
const box = (w, l, h, x = 0, y = 0, z = 0) => new THREE.BoxGeometry(w, l, h).translate(x, y, z + h / 2);

function treeGeometries() {
  const trunk = [new THREE.CylinderGeometry(0.12, 0.2, 2.6, 5).rotateX(Math.PI / 2).translate(0, 0, 1.3), [0.22, 0.16, 0.11]];
  const crown = new THREE.IcosahedronGeometry(2.6, 1);
  const pos = crown.attributes.position; // lumpy crown
  for (let i = 0; i < pos.count; i++) { const k = 1 + Math.sin(pos.getX(i) * 3.1) * Math.cos(pos.getY(i) * 2.7) * 0.12; pos.setXYZ(i, pos.getX(i) * k, pos.getY(i) * k, pos.getZ(i) * k * 0.9); }
  crown.computeVertexNormals();
  const deciduous = mergeGeoms([trunk, [crown.translate(0, 0, 4.6), [1, 1, 1]]]);
  const conifer = mergeGeoms([
    [new THREE.CylinderGeometry(0.1, 0.18, 2, 5).rotateX(Math.PI / 2).translate(0, 0, 1), [0.2, 0.14, 0.1]],
    [new THREE.ConeGeometry(2.2, 5, 7).rotateX(Math.PI / 2).translate(0, 0, 4), [1, 1, 1]],
    [new THREE.ConeGeometry(1.6, 4, 7).rotateX(Math.PI / 2).translate(0, 0, 6.6), [1, 1, 1]],
    [new THREE.ConeGeometry(1.0, 3, 7).rotateX(Math.PI / 2).translate(0, 0, 8.8), [1, 1, 1]],
  ]);
  return [deciduous, conifer];
}

// cars point +Y (forward), origin at the ground centre
function carGeometries() {
  const glass = [0.05, 0.06, 0.08], dark = [0.03, 0.03, 0.03], lightC = [0.9, 0.9, 0.85], tail = [0.5, 0.02, 0.02];
  const wheels = (w, l) => [[-w / 2, l * 0.32], [w / 2, l * 0.32], [-w / 2, -l * 0.32], [w / 2, -l * 0.32]].map(([x, y]) => [new THREE.CylinderGeometry(0.31, 0.31, 0.22, 8).rotateZ(Math.PI / 2).translate(x, y, 0.31), dark]);
  const sedan = mergeGeoms([[box(1.8, 4.6, 0.7, 0, 0, 0.3), [1, 1, 1]], [box(1.6, 2.4, 0.55, 0, -0.2, 1.0), glass], [box(1.62, 2.2, 0.05, 0, -0.2, 1.55), [1, 1, 1]],
    [box(1.5, 0.05, 0.15, 0, 2.3, 0.75), lightC], [box(1.5, 0.05, 0.12, 0, -2.3, 0.8), tail], ...wheels(1.72, 4.6)]);
  const hatch = mergeGeoms([[box(1.75, 4.0, 0.72, 0, 0, 0.3), [1, 1, 1]], [box(1.6, 2.5, 0.6, 0, -0.45, 1.02), glass], [box(1.62, 2.3, 0.05, 0, -0.45, 1.62), [1, 1, 1]],
    [box(1.4, 0.05, 0.15, 0, 2.0, 0.75), lightC], [box(1.4, 0.05, 0.15, 0, -2.0, 0.85), tail], ...wheels(1.68, 4.0)]);
  const suv = mergeGeoms([[box(1.95, 4.8, 0.95, 0, 0, 0.35), [1, 1, 1]], [box(1.8, 3.2, 0.65, 0, -0.4, 1.3), glass], [box(1.82, 3.0, 0.06, 0, -0.4, 1.95), [1, 1, 1]],
    [box(1.6, 0.05, 0.16, 0, 2.4, 0.95), lightC], [box(1.6, 0.05, 0.2, 0, -2.4, 1.0), tail], ...wheels(1.86, 4.8)]);
  const van = mergeGeoms([[box(2.0, 5.6, 2.1, 0, 0, 0.35), [1, 1, 1]], [box(1.9, 0.9, 0.7, 0, 2.4, 1.45), glass],
    [box(1.7, 0.05, 0.18, 0, 2.8, 0.85), lightC], [box(1.7, 0.05, 0.25, 0, -2.8, 0.9), tail], ...wheels(1.9, 5.6)]);
  const bus = mergeGeoms([[box(2.55, 12, 2.6, 0, 0, 0.4), [1, 1, 1]], [box(2.57, 10.5, 0.9, 0, -0.4, 1.6), glass], [box(2.3, 0.05, 1.2, 0, 6.0, 1.4), glass], ...wheels(2.4, 12).map(([g, c]) => [g.scale(1.4, 1, 1.4), c])]);
  return [
    { geo: sedan, len: 4.6, w: 1.8, hl: 0.75, tl: 0.8, weight: 0.38 },
    { geo: hatch, len: 4.0, w: 1.75, hl: 0.75, tl: 0.85, weight: 0.27 },
    { geo: suv, len: 4.8, w: 1.95, hl: 0.95, tl: 1.0, weight: 0.22 },
    { geo: van, len: 5.6, w: 2.0, hl: 0.85, tl: 0.9, weight: 0.09 },
    { geo: bus, len: 12, w: 2.55, hl: 0.9, tl: 1.0, weight: 0.04, minClass: 2 },
  ];
}
const CAR_COLOURS = [[0.8, 0.8, 0.8], [0.02, 0.02, 0.02], [0.35, 0.36, 0.38], [0.55, 0.56, 0.58], [0.6, 0.04, 0.03], [0.05, 0.1, 0.3], [0.75, 0.72, 0.65], [0.1, 0.18, 0.1], [0.65, 0.4, 0.05]];
const CLASS_RANK = { motorway: 4, trunk: 3, primary: 3, secondary: 2, tertiary: 2, minor: 1 };
const CLASS_SPEED = { motorway: 31, trunk: 25, primary: 15, secondary: 13, tertiary: 12, minor: 8.5 };

// --------------------------------------------------------------------------- road network + cars
class Traffic {
  constructor(tile, drive, left, types, matCar, cap) {
    this.tile = tile; this.types = types; this.left = left;
    // polylines with cumulative lengths; endpoint hash for continuing onto the next road
    this.roads = drive.map(d => {
      const p = d.pts, n = p.length / 3, cum = new Float32Array(n);
      for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(p[i * 3] - p[i * 3 - 3], p[i * 3 + 1] - p[i * 3 - 2]);
      return { ...d, n, cum, len: cum[n - 1], rank: CLASS_RANK[d.cls] || 1, lanes: d.width > 12 ? 2 : 1 };
    }).filter(r => r.len > 25);
    const key = (x, y) => `${Math.round(x / 3)},${Math.round(y / 3)}`;
    this.ends = new Map();
    this.roads.forEach((r, i) => {
      for (const [end, k] of [[0, 0], [1, r.n - 1]]) {
        const kk = key(r.pts[k * 3], r.pts[k * 3 + 1]);
        if (!this.ends.has(kk)) this.ends.set(kk, []);
        this.ends.get(kk).push([i, end]);
      }
    });
    this.key = key;
    // how many cars: proportional to road length × class
    let weight = 0; for (const r of this.roads) weight += r.len * (r.rank * r.rank) * (r.oneway ? 1 : 2);
    const N = Math.min(cap, Math.round(weight / 900));
    this.cars = [];
    this.meshes = types.map(t => { const m = new THREE.InstancedMesh(t.geo, matCar, Math.max(1, Math.ceil(N * t.weight * 1.6) + 2)); m.count = 0; m.frustumCulled = false; m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); return m; });
    this.lights = new LightField(N * 6 + 8, { dynamic: true });
    let total = 0; for (const r of this.roads) total += r.len * r.rank * r.rank;
    for (let c = 0; c < N && this.roads.length; c++) {
      let pick = Math.random() * total, ri = 0;
      for (; ri < this.roads.length - 1; ri++) { pick -= this.roads[ri].len * this.roads[ri].rank ** 2; if (pick <= 0) break; }
      const r = this.roads[ri];
      let ti = 0, rr = Math.random();
      for (; ti < types.length - 1; ti++) { rr -= types[ti].weight; if (rr <= 0) break; }
      if (types[ti].minClass && r.rank < types[ti].minClass) ti = 0;
      const mi = this.meshes[ti], inst = mi.count++;
      mi.setColorAt(inst, new THREE.Color().setRGB(...(ti === 4 ? [0.7, 0.1, 0.08] : CAR_COLOURS[Math.floor(Math.random() * CAR_COLOURS.length)])));
      const dir = r.oneway ? (r.oneway === -1 ? -1 : 1) : (Math.random() < 0.5 ? 1 : -1);
      const car = { road: ri, s: Math.random() * r.len, dir, v: (CLASS_SPEED[r.cls] || 10) * (0.7 + Math.random() * 0.3), type: ti, mesh: mi, inst,
        lane: r.lanes > 1 ? Math.floor(Math.random() * r.lanes) : 0, brake: 0, signal: 0, lightBase: this.lights.count, phase: Math.random() };
      // head lights (2), tail/brake (2), turn signals (2, amber, blinking)
      for (let k = 0; k < 6; k++) this.lights.add(0, 0, -1e4, 0, 0, 0, k < 2 ? 0.16 : 0.1, k >= 4 ? BLINK : STEADY, car.phase);
      this.cars.push(car);
    }
    for (const m of this.meshes) if (m.instanceColor) m.instanceColor.needsUpdate = true;
    this.lights.commit();
    this.sa = [0, 0, 0, 0, 0]; this.sb = [0, 0, 0, 0, 0];
    this.tmp = new THREE.Matrix4(); this.q = new THREE.Quaternion(); this.e = new THREE.Euler(); this.v3 = new THREE.Vector3(); this.s3 = new THREE.Vector3(1, 1, 1);
  }
  at(r, s, out) { // position + heading at arc length s
    s = Math.min(Math.max(s, 0), r.len);
    let lo = 0, hi = r.n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (r.cum[m] <= s) lo = m; else hi = m; }
    const t = (s - r.cum[lo]) / Math.max(1e-3, r.cum[hi] - r.cum[lo]), p = r.pts;
    out[0] = p[lo * 3] + (p[hi * 3] - p[lo * 3]) * t; out[1] = p[lo * 3 + 1] + (p[hi * 3 + 1] - p[lo * 3 + 1]) * t; out[2] = p[lo * 3 + 2] + (p[hi * 3 + 2] - p[lo * 3 + 2]) * t;
    out[3] = p[hi * 3] - p[lo * 3]; out[4] = p[hi * 3 + 1] - p[lo * 3 + 1];
    return out;
  }
  // heading change (rad) over the next `ahead` metres
  turnAhead(c, r, ahead) {
    const a = this.at(r, c.s, this.sa), b = this.at(r, c.s + c.dir * ahead, this.sb);
    const h0 = Math.atan2(a[3], a[4]), h1 = Math.atan2(b[3], b[4]);
    let d = h1 - h0; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
    return d;
  }
  next(c) {
    const r = this.roads[c.road], k = c.dir > 0 ? r.n - 1 : 0;
    const opts = (this.ends.get(this.key(r.pts[k * 3], r.pts[k * 3 + 1])) || []).filter(([i, end]) => i !== c.road && !(this.roads[i].oneway && end === 1));
    if (opts.length) {
      const [i, end] = opts[Math.floor(Math.random() * opts.length)];
      const nr = this.roads[i];
      c.road = i; c.dir = end === 0 ? 1 : -1; c.s = end === 0 ? 0 : nr.len; c.lane = Math.min(c.lane, nr.lanes - 1);
      c.v = Math.min(c.v, CLASS_SPEED[nr.cls] || 10);
    } else if (!r.oneway) { c.dir = -c.dir; } // dead end: u-turn
    else { c.road = Math.floor(Math.random() * this.roads.length); c.s = Math.random() * this.roads[c.road].len; }
  }
  update(dt, night, visible, globe) {
    const P = [0, 0, 0, 0, 0];
    const R = 6371008.8, cosl = Math.cos(this.tile.lat0 * DEG);
    this.gi = (this.gi || 0);
    const L = this.lights, la = L.offset.array, lc = L.color.array, ld = L.dir.array;
    for (const c of this.cars) {
      let r = this.roads[c.road];
      // speed control: slow for bends, brake lights when decelerating
      const vmax = CLASS_SPEED[r.cls] || 10, turn = Math.abs(this.turnAhead(c, r, 25));
      const target = turn > 0.6 ? Math.min(vmax, 6) : turn > 0.3 ? vmax * 0.6 : vmax;
      const a = target < c.v ? -3.5 : 1.6;
      c.brake = target < c.v - 0.5 ? 1 : Math.max(0, c.brake - dt * 2);
      c.v = Math.max(1.5, Math.min(target * 1.05, c.v + a * dt));
      const remaining = c.dir > 0 ? r.len - c.s : c.s;
      c.signal = turn > 0.5 && remaining < 45 ? Math.sign(this.turnAhead(c, r, Math.min(remaining + 15, 40))) : 0;
      c.s += c.v * c.dir * dt;
      if (c.s > r.len || c.s < 0) { this.next(c); r = this.roads[c.road]; }
      if (!visible) continue;
      this.at(r, c.s, P);
      const dx = P[3] * c.dir, dy = P[4] * c.dir, Ld = Math.hypot(dx, dy) || 1, ux = dx / Ld, uy = dy / Ld;
      // keep to the right (or left) lane
      const t = this.types[c.type];
      const off = (r.oneway ? (c.lane - (r.lanes - 1) / 2) * 3.4 : (1.9 + c.lane * 3.4)) * (this.left && !r.oneway ? -1 : 1);
      const x = P[0] + uy * off, y = P[1] - ux * off;
      if (((this.gi++) % 40) === 0 || c.gz === undefined) { // refresh this car's terrain correction now and then
        const h = globe.heightAt(this.tile.lat0 + y / R / DEG, this.tile.lon0 + x / (R * cosl) / DEG);
        const dem = P[2] + (x * x + y * y) / (2 * R);
        const corr = h == null ? 0 : THREE.MathUtils.clamp(h - dem, -30, 30);
        c.gz = c.gz === undefined ? corr : c.gz + (corr - c.gz) * 0.5;
      }
      const z = P[2] + 0.25 + Math.max(0, c.gz);
      this.e.set(0, 0, Math.atan2(-ux, uy));
      this.q.setFromEuler(this.e);
      this.tmp.compose(this.v3.set(x, y, z), this.q, this.s3);
      c.mesh.setMatrixAt(c.inst, this.tmp);
      // lights (local tile frame)
      const hx = ux * t.len / 2, hy = uy * t.len / 2, sx = uy * t.w * 0.38, sy = -ux * t.w * 0.38;
      const i0 = c.lightBase;
      const side = c.signal < 0 ? -1 : 1;
      const pts = [[x + hx + sx, y + hy + sy, z + t.hl], [x + hx - sx, y + hy - sy, z + t.hl], [x - hx + sx, y - hy + sy, z + t.tl], [x - hx - sx, y - hy - sy, z + t.tl],
        [x + hx * 0.98 + sx * 1.15 * side, y + hy * 0.98 + sy * 1.15 * side, z + t.hl], [x - hx * 0.98 + sx * 1.15 * side, y - hy * 0.98 + sy * 1.15 * side, z + t.tl]];
      const head = night ? 14 : 0, tail = (night ? 5 : 0) + c.brake * 14, sig = c.signal ? 22 : 0;
      const cols = [[head, head * 0.95, head * 0.85], [head, head * 0.95, head * 0.85], [tail, tail * 0.03, tail * 0.02], [tail, tail * 0.03, tail * 0.02], [sig, sig * 0.45, 0], [sig, sig * 0.45, 0]];
      for (let k = 0; k < 6; k++) {
        la.set(pts[k], (i0 + k) * 3); lc.set(cols[k], (i0 + k) * 3);
        const fwd = k < 2 ? 1 : k < 4 ? -1 : (k === 4 ? 1 : -1);
        ld[(i0 + k) * 3] = ux * fwd; ld[(i0 + k) * 3 + 1] = uy * fwd; ld[(i0 + k) * 3 + 2] = 0;
        L.params.array[(i0 + k) * 4 + 3] = k < 4 ? 0.2 : 0;
      }
    }
    if (visible) {
      for (const m of this.meshes) m.instanceMatrix.needsUpdate = true;
      L.offset.needsUpdate = L.color.needsUpdate = L.dir.needsUpdate = L.params.needsUpdate = true;
    }
  }
  dispose() { for (const m of this.meshes) m.dispose(); this.lights.geometry.dispose(); this.lights.material.dispose(); }
}

// --------------------------------------------------------------------------- system
export class CitySystem {
  constructor(app) {
    this.app = app;
    this.tiles = new Map();
    this.on = { buildings: true, nightlights: true, cars: true, trees: true };
    this.pending = new Map(); this.seq = 0; this.nightInFlight = 0; this.cityInFlight = 0;
  }
  init(engine) {
    this.engine = engine;
    const n = Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 4) >> 1));
    this.workers = Array.from({ length: n }, () => {
      const w = new Worker(new URL('./osmWorker.js', import.meta.url), { type: 'module' });
      w.onmessage = ({ data }) => { const cb = this.pending.get(data.id); this.pending.delete(data.id); cb?.(data); };
      return w;
    });
    this.group = new THREE.Group(); this.group.name = 'city'; engine.scene.add(this.group);
    this.matBuilding = litMaterial({ vertexColors: true, rough: 0.8, windows: 1, side: THREE.DoubleSide });
    // airport terminals / piers: glass curtain walls with cool interior light
    this.matTerminal = litMaterial({ vertexColors: true, rough: 0.25, metal: 0.35, windows: 1.4, windowColor: [0.62, 0.78, 1.0], side: THREE.DoubleSide });
    this.matRoad = litMaterial({ vertexColors: true, rough: 0.92, bias: 0.0028, nightEmissive: 0xffa24a, nightIntensity: 2.5e-3 });
    this.matMark = litMaterial({ vertexColors: true, rough: 0.6, bias: 0.0034, nightEmissive: 0xffa24a, nightIntensity: 3.5e-3 });
    this.matTree = litMaterial({ vertexColors: true, rough: 0.95 });
    this.matCar = litMaterial({ vertexColors: true, rough: 0.35, metal: 0.4 });
    this.treeGeo = treeGeometries();
    this.carTypes = carGeometries();
    terrainShared.uNightLevel.value = 3.0e-3;
    engine.globe.onTileReady.add(t => { t.nightState = null; });
  }
  post(msg) {
    const id = ++this.seq;
    return new Promise(res => { this.pending.set(id, res); this.workers[id % this.workers.length].postMessage({ ...msg, id }); });
  }
  setLayer(k, v) {
    if (!(k in this.on)) return;
    this.on[k] = v;
    if (k === 'nightlights') for (const t of this.engine.globe.tiles.values()) if (t.material) t.material.uniforms.uHasNight.value = v && t.material.uniforms.uNight.value !== BLANK_TEXTURE ? 1 : 0;
    for (const c of this.tiles.values()) this.applyVisibility(c);
  }
  applyVisibility(c) {
    if (c.buildings) c.buildings.visible = this.on.buildings;
    if (c.terminals) c.terminals.visible = this.on.buildings;
    if (c.trees) for (const m of c.trees) m.visible = this.on.trees;
    if (c.traffic) { for (const m of c.traffic.meshes) m.visible = this.on.cars; c.traffic.lights.mesh.visible = this.on.cars; }
  }

  // ------------------------------------------------------------ night lights on globe tiles
  updateNight(f) {
    if (!this.on.nightlights) return;
    const globe = this.engine.globe, sun = f.sunDir;
    const cand = [];
    for (const t of globe.visible) {
      if (t.z < 2 || !t.material) continue;
      // borrow an ancestor's texture until this tile's own arrives
      if (!t.nightOwn) this.borrowNight(t);
      if (t.nightState) continue;
      const c = t.center || t.mesh.position;
      const nightSide = t.z <= 5 || c.clone().normalize().dot(sun) < 0.3;
      if (nightSide) cand.push(t);
    }
    cand.sort((a, b) => a.z - b.z);
    const order = [];
    while (cand.length) { order.push(cand.shift()); if (cand.length) order.push(cand.pop()); }
    for (const t of order) {
      if (this.nightInFlight >= 6) break;
      t.nightState = 'loading'; this.nightInFlight++;
      this.post({ kind: 'night', z: t.z, x: t.x, y: t.y }).then(d => {
        this.nightInFlight--;
        if (t.state === 'disposed') { d.bitmap?.close?.(); return; }
        if (!d.ok || d.empty) { t.nightState = 'empty'; t.nightOwn = true; t.material.uniforms.uHasNight.value = 0; return; }
        const tex = new THREE.Texture(d.bitmap);
        tex.flipY = false; tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.anisotropy = 4;
        tex.needsUpdate = true;
        t.night = tex; t.nightOwn = true; t.nightState = 'ready'; t.nightGlow = d.glow;
        const u = t.material.uniforms;
        u.uNight.value = tex; u.uNightT.value.set(0, 0, 1, 1); u.uHasNight.value = this.on.nightlights ? 1 : 0;
      });
    }
  }
  // upward radiance of the city lights under the camera -> orange glow on cloud bases at night
  updateCityGlow(f) {
    const cu = this.app.weather?.clouds?.uniforms; if (!cu) return;
    const globe = this.engine.globe, g = f.camGeo;
    let best = null;
    for (const t of globe.visible) {
      if (!t.nightGlow || (best && t.z <= best.z)) continue;
      const n = 2 ** t.z, x = lonToTileX(g.lon, t.z), y = latToTileY(g.lat, t.z);
      if (x >= t.x && x < t.x + 1 && y >= t.y && y < t.y + 1) best = t;
    }
    const night = THREE.MathUtils.smoothstep(-f.sunDir.dot(this.engine.camera.position.clone().normalize()), -0.08, 0.12);
    const k = (this.on.nightlights ? 1 : 0) * night * terrainShared.uNightLevel.value * 1.4 * 1.6;
    const target = best ? best.nightGlow : [0, 0, 0];
    const v = cu.uCityGlow.value;
    v.x += (target[0] * k - v.x) * 0.05; v.y += (target[1] * k - v.y) * 0.05; v.z += (target[2] * k - v.z) * 0.05;
  }
  borrowNight(t) {
    let p = t.parent, dz = 1;
    while (p && !(p.nightOwn && p.night)) { if (p.nightState === 'empty') return; p = p.parent; dz++; }
    if (!p || !p.night) return;
    const u = t.material.uniforms, s = 1 / 2 ** dz;
    if (u.uNight.value === p.night) return;
    u.uNight.value = p.night;
    u.uNightT.value.set((t.x - p.x * 2 ** dz) * s, (t.y - p.y * 2 ** dz) * s, s, s);
    u.uHasNight.value = 1;
  }

  // ------------------------------------------------------------ 3D city tiles near the camera
  update(f, engine) {
    this.updateNight(f);
    this.updateCityGlow(f);
    const ctl = engine.controls, cam = engine.camera;
    const ground = engine.globe.heightAt(f.camGeo.lat, f.camGeo.lon) ?? 0;
    const agl = f.camGeo.h - ground;
    const center = ctl.mode === 'orbit' ? ctl.target : f.camGeo;
    const range = ctl.mode === 'orbit' ? ctl.range : agl * 1.5;
    const want = new Set();
    const active = (this.on.buildings || this.on.cars || this.on.trees) && agl < 14000 && range < 22000;
    if (active) {
      const R = THREE.MathUtils.clamp(range * 0.9, 1400, engine.mobile ? 3500 : 5200);
      const z = CITY_Z, n = 2 ** z;
      const cx = lonToTileX(center.lon, z), cy = latToTileY(center.lat, z);
      const tileM = 40075016 * Math.cos(center.lat * DEG) / n;
      const rr = Math.ceil(R / tileM);
      const list = [];
      for (let dy = -rr; dy <= rr; dy++) for (let dx = -rr; dx <= rr; dx++) {
        const x = Math.floor(cx) + dx, y = Math.floor(cy) + dy;
        if (y < 0 || y >= n) continue;
        const xx = ((x % n) + n) % n;
        const lat = tileToLat(y + 0.5, z), lon = tileToLon(xx + 0.5, z);
        const d = haversine(center.lat, center.lon, lat, lon);
        if (d > R + tileM * 0.75) continue;
        list.push([d, xx, y]);
      }
      list.sort((a, b) => a[0] - b[0]);
      for (const [d, x, y] of list) {
        const key = `${x}/${y}`; want.add(key);
        let c = this.tiles.get(key);
        if (!c && this.cityInFlight < 2) {
          c = { key, x, y, state: 'loading', d };
          this.tiles.set(key, c); this.cityInFlight++;
          this.post({ kind: 'city', x, y, trees: true, lamps: true, skipBoxes: this.airportBoxes() }).then(r => { this.cityInFlight--; this.onCity(c, r); });
        }
        if (c) { c.d = d; c.lastUsed = f.time; }
      }
    }
    // dispose far tiles (with hysteresis)
    for (const [k, c] of this.tiles) {
      if (!want.has(k) && f.time - (c.lastUsed || 0) > 8 && c.state !== 'loading') { this.disposeTile(c); this.tiles.delete(k); }
    }
    // per-frame: lamps on at night, cars
    const night = f.sunDir.dot(cam.position.clone().normalize()) < 0.05;
    this.night = night;
    for (const c of this.tiles.values()) {
      if (c.state !== 'ready') continue;
      if (c.lamps) c.lamps.material.uniforms.uGlobalOn.value = night ? 1 : 0;
      if (c.traffic && this.on.cars) c.traffic.update(Math.min(f.dt, 0.1) * (clock.isLive ? 1 : Math.min(4, Math.max(0, clock.rate || 1))), night, c.d < 4500, engine.globe);
    }
  }
  // airports built from Overpass draw their own terminals: the city leaves those out
  airportBoxes() {
    const out = [];
    for (const s of this.app.airports?.scenes.values() || []) if (s.state === 'complete' && s.source !== 'tiles' && s.bbox) out.push(s.bbox);
    return out;
  }
  invalidate(bbox) {
    const [la0, lo0, la1, lo1] = bbox, z = CITY_Z;
    for (const [k, c] of this.tiles) {
      const n = tileToLat(c.y, z), s = tileToLat(c.y + 1, z), w = tileToLon(c.x, z), e = tileToLon(c.x + 1, z);
      if (s < la1 && n > la0 && w < lo1 && e > lo0 && c.state !== 'loading') { this.disposeTile(c); this.tiles.delete(k); }
    }
  }
  onCity(c, d) {
    if (!d.ok || d.empty || !this.tiles.has(c.key)) { c.state = 'empty'; return; }
    const g = new THREE.Group();
    const m = enuMatrix(d.lat0, d.lon0); m.setPosition(geodeticToEcef(d.lat0, d.lon0, 0));
    g.matrixAutoUpdate = false; g.matrix.copy(m); g.matrixWorldNeedsUpdate = true;
    c.frame = m; c.frameInv = m.clone().invert(); c.lat0 = d.lat0; c.lon0 = d.lon0;
    const mesh = (buf, mat) => {
      if (!buf || !buf.pos.length) return null;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(buf.pos, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(buf.nor, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(buf.col, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(buf.uv, 2));
      geo.setAttribute('window', new THREE.BufferAttribute(buf.win, 1));
      geo.computeBoundingSphere();
      const o = new THREE.Mesh(geo, mat); g.add(o); return o;
    };
    c.roads = mesh(d.roads, this.matRoad);
    c.marks = mesh(d.marks, this.matMark);
    c.buildings = mesh(d.buildings, this.matBuilding);
    c.terminals = mesh(d.terminals, this.matTerminal);
    // street lamps: warm sodium on most streets, cooler LED on main roads
    if (d.lamps.length) {
      const L = new LightField(d.lamps.length / 4 + 1);
      c.lampPos = d.lamps;
      for (let i = 0; i < d.lamps.length; i += 4) {
        const major = d.lamps[i + 3] > 0.5;
        if (major) L.add(d.lamps[i], d.lamps[i + 1], d.lamps[i + 2], 11, 9.5, 7, 0.4, STEADY, 0, 0, 0, -1, 0);
        else L.add(d.lamps[i], d.lamps[i + 1], d.lamps[i + 2], 13, 7.2, 1.8, 0.36, STEADY, 0, 0, 0, -1, 0);
      }
      L.commit(); g.add(L.mesh); c.lamps = L;
    }
    // trees: winter-bare deciduous trees in the northern mid-latitudes in Dec-Feb (and Jun-Aug in the south)
    if (d.trees.length) {
      const month = new Date(clock.now).getUTCMonth();
      const winter = (d.lat0 > 42 && (month === 11 || month <= 1)) || (d.lat0 < -28 && month >= 5 && month <= 7);
      const autumn = (d.lat0 > 40 && (month === 9 || month === 10)) || (d.lat0 < -28 && (month === 3 || month === 4));
      const counts = [0, 0];
      for (let i = 0; i < d.trees.length; i += 5) counts[d.trees[i + 4]]++;
      c.trees = this.treeGeo.map((geo, k) => { const im = new THREE.InstancedMesh(geo, this.matTree, Math.max(1, counts[k])); im.count = 0; g.add(im); return im; });
      const M = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), col = new THREE.Color(), up = new THREE.Vector3(0, 0, 1);
      for (let i = 0; i < d.trees.length; i += 5) {
        const k = d.trees[i + 4], im = c.trees[k], sc = d.trees[i + 3];
        q.setFromAxisAngle(up, (i * 0.618) % 6.28);
        M.compose(p.set(d.trees[i], d.trees[i + 1], d.trees[i + 2] - 0.3), q, s.set(sc, sc, sc * (0.85 + (i % 7) * 0.05)));
        im.setMatrixAt(im.count, M);
        const h = (i * 0.37) % 1;
        if (k === 0 && winter) col.setRGB(0.2 + h * 0.06, 0.16 + h * 0.04, 0.12);
        else if (k === 0 && autumn) col.setRGB(0.35 + h * 0.25, 0.2 + h * 0.1, 0.04);
        else if (k === 0) col.setRGB(0.07 + h * 0.05, 0.16 + h * 0.08, 0.04);
        else col.setRGB(0.04 + h * 0.03, 0.11 + h * 0.05, 0.05);
        im.setColorAt(im.count, col); im.count++;
      }
      for (const im of c.trees) { im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true; im.computeBoundingSphere(); }
    }
    // cars
    if (d.drive.length) {
      const tr = new Traffic(c, d.drive, isLeftTraffic(d.lat0, d.lon0), this.carTypes, this.matCar, this.engine.mobile ? 90 : 220);
      if (tr.cars.length) { for (const im of tr.meshes) g.add(im); g.add(tr.lights.mesh); c.traffic = tr; }
    }
    c.group = g; this.group.add(g); c.state = 'ready';
    this.applyVisibility(c);
  }
  disposeTile(c) {
    if (!c.group) return;
    this.group.remove(c.group);
    for (const o of [c.roads, c.marks, c.buildings, c.terminals]) o?.geometry.dispose();
    if (c.lamps) { c.lamps.geometry.dispose(); c.lamps.material.dispose(); }
    if (c.trees) for (const im of c.trees) im.dispose();
    c.traffic?.dispose();
  }

  // nearest street lamps as real light sources for the lit materials (cars, buildings, aircraft)
  collectLights(camPos, out, maxDist = 220) {
    const v = new THREE.Vector3();
    for (const c of this.tiles.values()) {
      if (!c.lampPos || c.d > 3500) continue;
      v.copy(camPos).applyMatrix4(c.frameInv);
      const a = c.lampPos, md2 = maxDist * maxDist;
      for (let i = 0; i < a.length; i += 4) {
        const dx = a[i] - v.x, dy = a[i + 1] - v.y, dz = a[i + 2] - v.z, d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < md2) out.push([d2, new THREE.Vector3(a[i], a[i + 1], a[i + 2]).applyMatrix4(c.frame), 0.2]);
      }
    }
  }

  // Overpass-like OSM elements for an airport bounding box, from the vector tiles
  async aerowayFallback(bbox) {
    const [la0, lo0, la1, lo1] = bbox, z = CITY_Z;
    const x0 = Math.floor(lonToTileX(lo0, z)), x1 = Math.floor(lonToTileX(lo1, z));
    const y0 = Math.floor(latToTileY(la1, z)), y1 = Math.floor(latToTileY(la0, z));
    const jobs = [];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) jobs.push(this.post({ kind: 'aero', x, y }));
    const res = await Promise.all(jobs);
    const elements = [];
    for (const r of res) if (r.ok) elements.push(...r.elements);
    return { elements: mergeLines(elements) };
  }
}

// join line pieces split at tile borders (same aeroway class and ref, touching ends)
function mergeLines(elements) {
  const lines = [], rest = [];
  for (const e of elements) (e.tags.area || e.tags.building ? rest : lines).push(e);
  const close = (a, b) => Math.abs(a.lat - b.lat) < 1.2e-5 && Math.abs(a.lon - b.lon) < 1.2e-5;
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i], b = lines[j];
      if (a.tags.aeroway !== b.tags.aeroway || a.tags.ref !== b.tags.ref) continue;
      const ga = a.geometry, gb = b.geometry;
      let g = null;
      if (close(ga[ga.length - 1], gb[0])) g = ga.concat(gb.slice(1));
      else if (close(gb[gb.length - 1], ga[0])) g = gb.concat(ga.slice(1));
      else if (close(ga[ga.length - 1], gb[gb.length - 1])) g = ga.concat(gb.slice(0, -1).reverse());
      else if (close(ga[0], gb[0])) g = gb.slice().reverse().concat(ga.slice(1));
      if (g) { a.geometry = g; lines.splice(j, 1); merged = true; break outer; }
    }
  }
  return rest.concat(lines);
}
