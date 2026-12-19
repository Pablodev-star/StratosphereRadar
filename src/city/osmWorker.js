// OpenStreetMap vector tiles (OpenFreeMap, OpenMapTiles schema) -> geometry, off the main thread.
//  'city'  : z14 tile -> 3D buildings, roads (+markings), street lamps, trees, drivable polylines,
//            aeroway features (fallback for airports when Overpass is unavailable)
//  'night' : any zoom -> night-lights texture with the real shapes of streets, buildings and towns
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader as Pbf } from 'pbf';
import earcut from 'earcut';

const DEG = Math.PI / 180, R = 6371008.8;
const TERRAIN_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
let TILE_URL = null;

async function tileUrl() {
  if (TILE_URL) return TILE_URL;
  try { const j = await (await fetch('https://tiles.openfreemap.org/planet')).json(); TILE_URL = j.tiles[0]; }
  catch { TILE_URL = 'https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf'; }
  return TILE_URL;
}
const vtCache = new Map();
async function loadVT(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (vtCache.has(key)) return vtCache.get(key);
  const p = (async () => {
    const url = (await tileUrl()).replace('{z}', z).replace('{x}', x).replace('{y}', y);
    const r = await fetch(url);
    if (!r.ok) return null;
    return new VectorTile(new Pbf(new Uint8Array(await r.arrayBuffer())));
  })().catch(() => null);
  vtCache.set(key, p);
  if (vtCache.size > 64) vtCache.delete(vtCache.keys().next().value);
  return p;
}
async function loadDEM(z, x, y) {
  try {
    const r = await fetch(TERRAIN_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y));
    if (!r.ok) return null;
    const bmp = await createImageBitmap(await r.blob());
    const c = new OffscreenCanvas(256, 256), g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0);
    const d = g.getImageData(0, 0, 256, 256).data, h = new Float32Array(65536);
    for (let i = 0; i < 65536; i++) h[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
    return h;
  } catch { return null; }
}

function tile2lon(x, z) { return x / 2 ** z * 360 - 180; }
function tile2lat(y, z) { const n = Math.PI - 2 * Math.PI * y / 2 ** z; return Math.atan(Math.sinh(n)) / DEG; }
function hash(n) { n = Math.sin(n * 127.1 + 311.7) * 43758.5453; return n - Math.floor(n); }
function ringArea(r) { let a = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j].x - r[i].x) * (r[j].y + r[i].y); return a; }
function classifyRings(rings) {
  const polys = []; let cur = null;
  for (const r of rings) {
    if (r.length < 3) continue;
    const a = ringArea(r);
    if (a === 0) continue;
    if (a > 0 || !cur) { cur = [r]; polys.push(cur); } else cur.push(r);
  }
  return polys;
}
// clip a polyline to the tile square [0, ext]² (neighbouring tiles then meet exactly at the border)
function clipLine(line, ext) {
  const out = []; let cur = null;
  for (let i = 1; i < line.length; i++) {
    let x0 = line[i - 1].x, y0 = line[i - 1].y, x1 = line[i].x, y1 = line[i].y;
    let t0 = 0, t1 = 1; const dx = x1 - x0, dy = y1 - y0; let ok = true;
    for (const [p, q] of [[-dx, x0], [dx, ext - x0], [-dy, y0], [dy, ext - y0]]) {
      if (p === 0) { if (q < 0) { ok = false; break; } continue; }
      const r = q / p;
      if (p < 0) { if (r > t1) { ok = false; break; } if (r > t0) t0 = r; }
      else { if (r < t0) { ok = false; break; } if (r < t1) t1 = r; }
    }
    if (!ok) { cur = null; continue; }
    const a = { x: x0 + dx * t0, y: y0 + dy * t0 }, b = { x: x0 + dx * t1, y: y0 + dy * t1 };
    if (!cur || t0 > 0) { cur = [a]; out.push(cur); }
    cur.push(b);
    if (t1 < 1) cur = null;
  }
  return out.filter(l => l.length > 1);
}
function parseColour(c) {
  if (!c || c[0] !== '#') return null;
  const v = c.length === 4 ? c.slice(1).split('').map(h => parseInt(h + h, 16)) : [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16));
  return v.some(isNaN) ? null : v.map(x => Math.pow(x / 255, 2.2));
}

// ------------------------------------------------------------------------------------- night lights
const ROAD_W = { motorway: 16, trunk: 13, primary: 11, secondary: 9, tertiary: 8, minor: 6, service: 4, track: 0, path: 0, rail: 0, transit: 0, ferry: 0, busway: 6, raceway: 0, pier: 0, bridleway: 0, cable_car: 0 };

async function night({ z, x, y }) {
  const zz = Math.min(z, 14), dz = z - zz;
  const px = x >> dz, py = y >> dz;
  const vt = await loadVT(zz, px, py);
  const S = z >= 12 ? 512 : 256;
  const cv = new OffscreenCanvas(S, S), g = cv.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, S, S);
  if (!vt) return { empty: true };
  const sub = 2 ** dz, ox = x - px * sub, oy = y - py * sub;
  const mpp = 40075016 * Math.cos(tile2lat(y + 0.5, z) * DEG) / 2 ** z / S; // metres per pixel
  let any = false;
  const tf = (layer) => { const k = S * sub / layer.extent; g.setTransform(k, 0, 0, k, -ox * S, -oy * S); return k; };
  const path = (geom, close) => { g.beginPath(); for (const ring of geom) { ring.forEach((p, i) => i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)); if (close) g.closePath(); } };
  g.globalCompositeOperation = 'lighter';
  // towns: diffuse glow (what you see from orbit), sized by place class and rank
  const low = z <= 8;
  const place = vt.layers.place;
  if (place && z <= 12) {
    const k = tf(place);
    for (let i = 0; i < place.length; i++) {
      const f = place.feature(i), c = f.properties.class, rank = f.properties.rank || 10;
      let rad = { city: 9000, town: 3500, village: 1200, suburb: 1500, quarter: 900, neighbourhood: 600, hamlet: 350 }[c];
      if (!rad) continue;
      if (c === 'city') rad *= rank <= 2 ? 2.2 : rank <= 4 ? 1.6 : rank <= 6 ? 1.2 : 1;
      const p = f.loadGeometry()[0][0], rpx = rad / mpp, r = Math.max(rpx, low ? 1.6 : 1) / k;
      const a = Math.min(1, (c === 'city' ? 0.75 : c === 'town' ? 0.55 : 0.4) * (low ? 1.6 : 1) * Math.min(1, rpx / 1.2 + 0.35));
      const gr = g.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
      gr.addColorStop(0, `rgba(255,196,120,${a})`); gr.addColorStop(0.45, `rgba(255,172,92,${a * 0.4})`); gr.addColorStop(1, 'rgba(255,160,80,0)');
      g.fillStyle = gr; g.beginPath(); g.arc(p.x, p.y, r, 0, 7); g.fill(); any = true;
    }
  }
  // urban land use: dim warm base
  const lu = vt.layers.landuse;
  if (lu) {
    tf(lu);
    for (let i = 0; i < lu.length; i++) {
      const f = lu.feature(i), c = f.properties.class;
      const a = { residential: 0.07, commercial: 0.14, retail: 0.14, industrial: 0.1, railway: 0.06, neighbourhood: 0.05 }[c];
      if (!a) {
        // low zooms carry suburbs/quarters as points: small glows
        if (low && f.type === 1 && (c === 'suburb' || c === 'quarter')) {
          const p = f.loadGeometry()[0][0], k = S * sub / lu.extent, r = Math.max(1.2, 1400 / mpp) / k;
          const gr = g.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
          gr.addColorStop(0, 'rgba(255,190,115,0.45)'); gr.addColorStop(1, 'rgba(255,170,90,0)');
          g.fillStyle = gr; g.beginPath(); g.arc(p.x, p.y, r, 0, 7); g.fill(); any = true;
        }
        continue;
      }
      g.fillStyle = `rgba(255,175,95,${a})`; path(f.loadGeometry(), true); g.fill('evenodd'); any = true;
    }
  }
  // airports: floodlit aprons
  const aw = vt.layers.aeroway;
  if (aw) {
    tf(aw);
    for (let i = 0; i < aw.length; i++) {
      const f = aw.feature(i), c = f.properties.class;
      if (c === 'apron' && f.type === 3) { g.fillStyle = 'rgba(255,225,180,0.55)'; path(f.loadGeometry(), true); g.fill(); any = true; }
      if (c === 'runway' && f.type === 2) { const k = S * sub / aw.extent; g.strokeStyle = 'rgba(255,250,235,0.5)'; g.lineWidth = Math.max(0.6, 45 / mpp / k * 0.3); path(f.loadGeometry(), false); g.stroke(); }
    }
  }
  // streets: sodium / LED lighting along the real street network
  const tr = vt.layers.transportation;
  if (tr) {
    const k = tf(tr);
    for (let i = 0; i < tr.length; i++) {
      const f = tr.feature(i), p = f.properties;
      const w = ROAD_W[p.class]; if (!w || f.type !== 2 || p.brunnel === 'tunnel') continue;
      const major = p.class === 'motorway' || p.class === 'trunk' || p.class === 'primary';
      const lw = Math.max(low ? 0.9 : 0.35, (w + 10) / mpp) / k;
      const bright = low ? (major ? 0.35 : 0.2) : major ? 0.75 : p.class === 'service' ? 0.3 : 0.55;
      g.lineCap = 'round'; g.lineJoin = 'round';
      g.strokeStyle = major ? `rgba(255,214,160,${bright})` : `rgba(255,170,80,${bright})`;
      g.lineWidth = lw; path(f.loadGeometry(), false); g.stroke(); any = true;
    }
  }
  // buildings: windows
  const b = vt.layers.building;
  if (b && zz >= 13) {
    tf(b);
    for (let i = 0; i < b.length; i++) {
      const f = b.feature(i), hgt = f.properties.render_height || 6;
      const a = Math.min(0.5, 0.08 + hgt * 0.006) * (0.4 + hash(i) * 0.8);
      g.fillStyle = `rgba(255,${190 + Math.round(hash(i * 3) * 40)},140,${a})`; path(f.loadGeometry(), true); g.fill(); any = true;
    }
  }
  // water stays dark
  g.globalCompositeOperation = 'source-over';
  const wt = vt.layers.water;
  if (wt) { tf(wt); g.fillStyle = '#000'; for (let i = 0; i < wt.length; i++) { const f = wt.feature(i); if (f.type === 3) { path(f.loadGeometry(), true); g.fill('evenodd'); } } }
  if (!any) return { empty: true };
  // mean of the squared texture (what the terrain shader emits): city glow on cloud bases
  const img = g.getImageData(0, 0, S, S).data, glow = [0, 0, 0];
  for (let i = 0; i < img.length; i += 4 * 7) for (let k = 0; k < 3; k++) glow[k] += (img[i + k] / 255) ** 2;
  const n = img.length / (4 * 7);
  return { bitmap: cv.transferToImageBitmap(), glow: glow.map(v => v / n) };
}

// ------------------------------------------------------------------------------------- 3D city tile
function geomBuf() { return { pos: [], nor: [], col: [], uv: [], win: [] }; }
function tri(B, a, b, c, col, n, uv, win = 0) {
  B.pos.push(...a, ...b, ...c);
  for (let i = 0; i < 3; i++) { B.nor.push(n[0], n[1], n[2]); B.col.push(col[0], col[1], col[2]); B.win.push(win); }
  if (uv) B.uv.push(...uv); else B.uv.push(0, 0, 0, 0, 0, 0);
}
function pack(B) {
  return { pos: new Float32Array(B.pos), nor: new Float32Array(B.nor), col: new Float32Array(B.col), uv: new Float32Array(B.uv), win: new Float32Array(B.win) };
}

const FACADES = [[0.62, 0.58, 0.52], [0.72, 0.7, 0.66], [0.55, 0.5, 0.45], [0.5, 0.36, 0.28], [0.66, 0.62, 0.55], [0.45, 0.47, 0.5], [0.78, 0.76, 0.72], [0.58, 0.46, 0.36]];
const ROOFS = [[0.32, 0.3, 0.29], [0.42, 0.2, 0.14], [0.36, 0.36, 0.37], [0.25, 0.25, 0.26], [0.5, 0.48, 0.45]];

async function city({ x, y, trees, lamps: wantLamps, skipBoxes }) {
  const z = 14;
  const [vt, dem] = await Promise.all([loadVT(z, x, y), loadDEM(z, x, y)]);
  if (!vt) return { empty: true };
  const lon0 = tile2lon(x + 0.5, z), lat0 = tile2lat(y + 0.5, z);
  const cosl = Math.cos(lat0 * DEG);
  const lonW = tile2lon(x, z), lonE = tile2lon(x + 1, z);
  // tile pixel (0..1 fraction) -> ENU metres + terrain height
  const toLL = (fx, fy) => [tile2lat(y + fy, z), lonW + (lonE - lonW) * fx];
  const H = (fx, fy) => {
    if (!dem) return 0;
    const X = Math.min(255, Math.max(0, fx * 256 - 0.5)), Y = Math.min(255, Math.max(0, fy * 256 - 0.5));
    const x0 = Math.floor(X), y0 = Math.floor(Y), x1 = Math.min(255, x0 + 1), y1 = Math.min(255, y0 + 1), tx = X - x0, ty = Y - y0;
    const h = (dem[y0 * 256 + x0] * (1 - tx) + dem[y0 * 256 + x1] * tx) * (1 - ty) + (dem[y1 * 256 + x0] * (1 - tx) + dem[y1 * 256 + x1] * tx) * ty;
    return Math.max(h, 0);
  };
  const h0 = H(0.5, 0.5);
  const enu = (fx, fy) => {
    const [la, lo] = toLL(fx, fy);
    const e = (lo - lon0) * DEG * R * cosl, n = (la - lat0) * DEG * R;
    return [e, n, -(e * e + n * n) / (2 * R)];
  };
  const out = { lat0, lon0, h0, buildings: null, roads: null, marks: null, lamps: [], trees: [], drive: [] };
  const B = geomBuf(), RD = geomBuf(), MK = geomBuf();
  // apron polygons: buildings next to them are airport buildings (terminals, piers, hangars)
  const aprons = [];
  const aw = vt.layers.aeroway;
  const lc = vt.layers.landcover, lu = vt.layers.landuse;
  if (aw) for (let i = 0; i < aw.length; i++) { const f = aw.feature(i); if (f.type === 3 && f.properties.class === 'apron') aprons.push(...classifyRings(f.loadGeometry()).map(p => p[0])); }
  const skip = (skipBoxes || []);
  const mpu0 = 40075016 * Math.cos(lat0 * DEG) / 2 ** z / 4096;
  const nearApron = (px, py, dist) => aprons.some(r => pip(r, px, py) || r.some((q, k) => { const o = r[(k + 1) % r.length]; return segDist(px, py, q.x, q.y, o.x, o.y) < dist; }));
  const BT = geomBuf();

  // ---------------- buildings
  const bl = vt.layers.building;
  if (bl) {
    const ext = bl.extent;
    for (let i = 0; i < bl.length; i++) {
      const f = bl.feature(i), p = f.properties;
      if (p.hide_3d) continue;
      const polys = classifyRings(f.loadGeometry());
      for (const poly of polys) {
        const outer = poly[0];
        let cx = 0, cy = 0; for (const q of outer) { cx += q.x; cy += q.y; } cx /= outer.length; cy /= outer.length;
        if (cx < 0 || cy < 0 || cx >= ext || cy >= ext) continue;
        const mpu = mpu0 * 4096 / ext;
        const airport = aprons.length && nearApron(cx, cy, (80 + Math.sqrt(Math.abs(ringArea(outer)) / 2) * mpu * 0.5) / mpu);
        if (airport && skip.length) { const [la, lo] = toLL(cx / ext, cy / ext); if (skip.some(b => la > b[0] && la < b[2] && lo > b[1] && lo < b[3])) continue; }
        const terminal = airport && Math.abs(ringArea(outer)) / 2 * mpu * mpu > 2500;
        const Bt = terminal ? BT : B;
        const hgt = p.render_height || 8 + hash(i) * 5, minH = p.render_min_height || 0;
        const rings = poly.map(r => r.map(q => enu(q.x / ext, q.y / ext)));
        let base = Infinity; for (const q of outer) base = Math.min(base, H(q.x / ext, q.y / ext));
        const facade = terminal ? [0.34, 0.42, 0.5] : parseColour(p.colour) || FACADES[Math.floor(hash(i * 7.3) * FACADES.length)];
        const roof = terminal ? [0.62, 0.63, 0.64] : ROOFS[Math.floor(hash(i * 3.1) * ROOFS.length)];
        const shade = 0.85 + hash(i * 1.7) * 0.3;
        const fc = facade.map(v => v * shade);
        const z0 = base + minH, z1 = base + hgt;
        const floorH = hgt > 40 ? 3.6 : 3.2;
        for (const ring of rings) {
          let u = 0;
          // CW/CCW: outer rings in tile coords (y down) have positive area -> in ENU (y up) clockwise
          for (let k = 0; k < ring.length; k++) {
            const a = ring[k], b = ring[(k + 1) % ring.length];
            const L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L < 0.1) continue;
            const n = [(a[1] - b[1]) / L, (b[0] - a[0]) / L, 0];
            const A0 = [a[0], a[1], a[2] + z0 - (minH ? 0 : 1)], B0 = [b[0], b[1], b[2] + z0 - (minH ? 0 : 1)], A1 = [a[0], a[1], a[2] + z1], B1 = [b[0], b[1], b[2] + z1];
            const u0 = u / 3.4, u1 = (u + L) / 3.4, v0 = minH / floorH, v1 = hgt / floorH;
            const w = hgt >= 5 ? 1 : 0;
            tri(Bt, A0, B1, B0, fc, n, [u0, v0, u1, v1, u1, v0], w);
            tri(Bt, A0, A1, B1, fc, n, [u0, v0, u0, v1, u1, v1], w);
            u += L;
          }
        }
        const flat = [], holes = [];
        rings.forEach((r, k) => { if (k) holes.push(flat.length / 2); for (const q of r) flat.push(q[0], q[1]); });
        const idx = earcut(flat, holes);
        const allPts = rings.flat(), zr = k => allPts[k][2] + z1;
        for (let k = 0; k < idx.length; k += 3) {
          const P = j => [flat[idx[j] * 2], flat[idx[j] * 2 + 1], zr(idx[j])];
          const a = P(k), b = P(k + 1), c = P(k + 2);
          if ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) >= 0) tri(Bt, a, b, c, roof, [0, 0, 1]);
          else tri(Bt, a, c, b, roof, [0, 0, 1]);
        }
      }
    }
  }

  // ---------------- roads, markings, lamps, drivable polylines
  const tr = vt.layers.transportation;
  if (tr) {
    const ext = tr.extent;
    for (let i = 0; i < tr.length; i++) {
      const f = tr.feature(i), p = f.properties;
      if (f.type !== 2 || p.brunnel === 'tunnel') continue;
      const w = ROAD_W[p.class]; if (!w) continue;
      const width = p.class === 'motorway' && !p.oneway ? 22 : w;
      for (const line of f.loadGeometry().flatMap(l => clipLine(l, ext))) {
        // subdivide and drape
        const pts = [];
        for (let k = 0; k < line.length; k++) {
          const a = line[k];
          if (k) {
            const b = line[k - 1];
            const ea = enu(a.x / ext, a.y / ext), eb = enu(b.x / ext, b.y / ext);
            const L = Math.hypot(ea[0] - eb[0], ea[1] - eb[1]), n = Math.max(1, Math.ceil(L / 14));
            for (let s = 1; s <= n; s++) { const t = s / n; const fx = (b.x + (a.x - b.x) * t) / ext, fy = (b.y + (a.y - b.y) * t) / ext; const q = enu(fx, fy); q[2] += H(fx, fy); pts.push(q); }
          } else { const q = enu(a.x / ext, a.y / ext); q[2] += H(a.x / ext, a.y / ext); pts.push(q); }
        }
        if (pts.length < 2) continue;
        if (p.brunnel === 'bridge') { const za = pts[0][2], zb = pts[pts.length - 1][2]; pts.forEach((q, k) => q[2] = Math.max(q[2], za + (zb - za) * k / (pts.length - 1)) + 0.5); }
        const shade = p.class === 'motorway' || p.class === 'trunk' ? 0.095 : p.class === 'service' ? 0.075 : 0.085;
        const col = [shade, shade, shade * 1.04];
        ribbon(RD, pts, width, col, 0.25);
        if (['motorway', 'trunk', 'primary', 'secondary', 'tertiary'].includes(p.class)) {
          if (p.oneway || p.class === 'motorway') { ribbon(MK, offsetLine(pts, width / 2 - 0.6), 0.15, [0.7, 0.7, 0.68], 0.3); ribbon(MK, offsetLine(pts, -width / 2 + 0.6), 0.15, [0.7, 0.7, 0.68], 0.3); }
          else dashed(MK, pts, 0.14, [0.72, 0.72, 0.7], 0.3, 3, 6);
        }
        // street lamps
        if (wantLamps && p.class !== 'service' && p.class !== 'track') {
          const major = p.class === 'motorway' || p.class === 'trunk' || p.class === 'primary';
          const sp = major ? 40 : 32; let acc = hash(i) * sp, side = 1;
          for (let k = 1; k < pts.length; k++) {
            const a = pts[k - 1], b = pts[k], L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L < 0.01) continue;
            const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L;
            while (acc < L) {
              const t = acc / L, o = (width / 2 + 1.0) * side;
              out.lamps.push(a[0] + (b[0] - a[0]) * t - uy * o, a[1] + (b[1] - a[1]) * t + ux * o, a[2] + (b[2] - a[2]) * t + (major ? 10 : 8), major ? 1 : 0);
              acc += sp; side = -side;
            }
            acc -= L;
          }
        }
        if (['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor'].includes(p.class) && p.brunnel !== 'tunnel') {
          const flat = new Float32Array(pts.length * 3); pts.forEach((q, k) => flat.set(q, k * 3));
          out.drive.push({ cls: p.class, oneway: p.oneway || 0, width, pts: flat });
        }
      }
    }
  }

  // ---------------- trees in woods and parks
  if (trees) {
    const areas = [];
    if (lc) for (let i = 0; i < lc.length; i++) { const f = lc.feature(i); if (f.properties.class === 'wood' || f.properties.class === 'forest') areas.push([f, 9, lc.extent, 0.35]); }
    const pk = vt.layers.park;
    if (pk) for (let i = 0; i < pk.length; i++) areas.push([pk.feature(i), 13, pk.extent, 0.8]);
    if (lu) for (let i = 0; i < lu.length; i++) { const f = lu.feature(i); if (f.properties.class === 'cemetery') areas.push([f, 12, lu.extent, 0.6]); }
    let count = 0;
    for (const [f, spacing, ext, deciduous] of areas) {
      if (f.type !== 3) continue;
      for (const poly of classifyRings(f.loadGeometry())) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const q of poly[0]) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y); }
        const stepPx = spacing / (40075016 * Math.cos(lat0 * DEG) / 2 ** z) * ext;
        for (let gy = minY; gy < maxY; gy += stepPx) for (let gx = minX; gx < maxX; gx += stepPx) {
          if (count > 7000) break;
          const jx = gx + (hash(gx * 1.3 + gy) - 0.5) * stepPx * 0.9, jy = gy + (hash(gy * 1.7 - gx) - 0.5) * stepPx * 0.9;
          if (!poly.reduce((c, r) => c !== pip(r, jx, jy), false)) continue;
          const q = enu(jx / ext, jy / ext); q[2] += H(jx / ext, jy / ext);
          const kind = hash(jx * 0.1 + jy) < deciduous ? 0 : 1;
          out.trees.push(q[0], q[1], q[2], 0.7 + hash(jx + jy * 3) * 0.6, kind);
          count++;
        }
      }
    }
  }
  out.buildings = pack(B); out.terminals = pack(BT); out.roads = pack(RD); out.marks = pack(MK);
  out.lamps = new Float32Array(out.lamps); out.trees = new Float32Array(out.trees);
  return out;
}
function segDist(px, py, ax, ay, bx, by) { const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy; const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0; return Math.hypot(px - ax - dx * t, py - ay - dy * t); }
function pip(r, x, y) { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) if (((r[i].y > y) !== (r[j].y > y)) && x < (r[j].x - r[i].x) * (y - r[i].y) / (r[j].y - r[i].y) + r[i].x) c = !c; return c; }
function offsetLine(pts, d) {
  return pts.map((p, k) => {
    const a = pts[Math.max(0, k - 1)], b = pts[Math.min(pts.length - 1, k + 1)];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [p[0] - (b[1] - a[1]) / L * d, p[1] + (b[0] - a[0]) / L * d, p[2]];
  });
}
function ribbon(Bf, pts, w, col, lift) {
  const L = offsetLine(pts, w / 2), Rr = offsetLine(pts, -w / 2);
  for (let k = 1; k < pts.length; k++) {
    const a = [...L[k - 1]], b = [...Rr[k - 1]], c = [...L[k]], d = [...Rr[k]];
    a[2] += lift; b[2] += lift; c[2] += lift; d[2] += lift;
    tri(Bf, a, b, d, col, [0, 0, 1]); tri(Bf, a, d, c, col, [0, 0, 1]);
  }
}
function dashed(Bf, pts, w, col, lift, on, off) {
  let acc = 0, draw = true, seg = [pts[0]];
  for (let k = 1; k < pts.length; k++) {
    const a = pts[k - 1], b = pts[k]; let L = Math.hypot(b[0] - a[0], b[1] - a[1]), t0 = 0;
    while (L - t0 > 0) {
      const rem = (draw ? on : off) - acc, take = Math.min(rem, L - t0);
      t0 += take; acc += take;
      const p = [a[0] + (b[0] - a[0]) * t0 / L, a[1] + (b[1] - a[1]) * t0 / L, a[2] + (b[2] - a[2]) * t0 / L];
      if (draw) seg.push(p);
      if (acc >= (draw ? on : off) - 1e-6) { if (draw && seg.length > 1) ribbon(Bf, seg, w, col, lift); draw = !draw; acc = 0; seg = [p]; }
    }
  }
}

// ------------------------------------------------------------------------------------- airport fallback
// Overpass-like elements for AirportScene.addOSM from the vector tiles (when Overpass is unavailable)
async function aero({ x, y }) {
  const z = 14, vt = await loadVT(z, x, y);
  if (!vt) return { elements: [] };
  const lonW = tile2lon(x, z), lonE = tile2lon(x + 1, z);
  const ll = (q, ext) => ({ lat: tile2lat(y + q.y / ext, z), lon: lonW + (lonE - lonW) * q.x / ext });
  const elements = [];
  const aw = vt.layers.aeroway, aerodromes = [];
  if (aw) for (let i = 0; i < aw.length; i++) {
    const f = aw.feature(i), p = f.properties, ext = aw.extent;
    const cls = p.class === 'aerodrome' ? 'aerodrome' : p.class;
    if (f.type === 3) for (const poly of classifyRings(f.loadGeometry())) {
      if (cls === 'aerodrome') aerodromes.push(poly[0]);
      const g = poly[0].map(q => ll(q, ext)); g.push(g[0]);
      elements.push({ type: 'way', tags: { aeroway: cls, ref: p.ref || '', area: 'yes' }, geometry: g, holes: poly.slice(1).map(r => { const h = r.map(q => ll(q, ext)); h.push(h[0]); return h; }) });
    } else if (f.type === 2) for (const line of f.loadGeometry().flatMap(l => clipLine(l, ext))) {
      elements.push({ type: 'way', tags: { aeroway: cls, ref: p.ref || '' }, geometry: line.map(q => ll(q, ext)) });
    }
  }
  const lu = vt.layers.landuse;
  if (lu) for (let i = 0; i < lu.length; i++) { const f = lu.feature(i); if (f.properties.class === 'aerodrome' || f.properties.class === 'airport') aerodromes.push(...classifyRings(f.loadGeometry()).map(p => p[0])); }
  return { elements };
}

self.onmessage = async ({ data }) => {
  try {
    const res = data.kind === 'night' ? await night(data) : data.kind === 'aero' ? await aero(data) : await city(data);
    const tr = [];
    if (res.bitmap) tr.push(res.bitmap);
    for (const k of ['buildings', 'terminals', 'roads', 'marks']) if (res[k]) for (const a of Object.values(res[k])) tr.push(a.buffer);
    if (res.lamps) tr.push(res.lamps.buffer); if (res.trees) tr.push(res.trees.buffer);
    self.postMessage({ id: data.id, ok: true, ...res }, tr);
  } catch (e) { self.postMessage({ id: data.id, ok: false, error: String(e.message || e) }); }
};
