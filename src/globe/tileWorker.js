// Builds terrain tile meshes off the main thread.
// Heights: AWS Terrain Tiles (Terrarium encoding, z0-15, bathymetry included).
const A = 6378137.0, F = 1 / 298.257223563, E2 = F * (2 - F), DEG = Math.PI / 180;
const TERRAIN_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const cache = new Map(); // key -> Promise<Float32Array|null>
const MAX_CACHE = 160;

function ecef(lat, lon, h, out, o) {
  const sl = Math.sin(lat), cl = Math.cos(lat);
  const N = A / Math.sqrt(1 - E2 * sl * sl);
  out[o] = (N + h) * cl * Math.cos(lon); out[o + 1] = (N + h) * cl * Math.sin(lon); out[o + 2] = (N * (1 - E2) + h) * sl;
}
function tileLat(y, z) { const n = Math.PI - (2 * Math.PI * y) / 2 ** z; return Math.atan(Math.sinh(n)); }

async function fetchTerrain(z, x, y) {
  const key = z + '/' + x + '/' + y;
  if (cache.has(key)) { const v = cache.get(key); cache.delete(key); cache.set(key, v); return v; }
  const p = (async () => {
    try {
      const r = await fetch(TERRAIN_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y));
      if (!r.ok) return null;
      const bmp = await createImageBitmap(await r.blob());
      const c = new OffscreenCanvas(256, 256); const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(bmp, 0, 0); bmp.close?.();
      const d = g.getImageData(0, 0, 256, 256).data;
      const h = new Float32Array(65536);
      for (let i = 0; i < 65536; i++) h[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
      return h;
    } catch (e) { return null; }
  })();
  cache.set(key, p);
  if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  return p;
}

function sampler(h, px0, py0, span) {
  // sample terrain tile (256x256) in a sub-window [px0, px0+span] (pixel units), bilinear
  return (u, v) => {
    const fx = Math.min(255, Math.max(0, px0 + u * span - 0.5)), fy = Math.min(255, Math.max(0, py0 + v * span - 0.5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(255, x0 + 1), y1 = Math.min(255, y0 + 1);
    const tx = fx - x0, ty = fy - y0;
    const a = h[y0 * 256 + x0], b = h[y0 * 256 + x1], c = h[y1 * 256 + x0], d = h[y1 * 256 + x1];
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  };
}

async function build({ id, z, x, y, seg, exaggeration, flatZones }) {
  // choose terrain source tile: 3 levels up (256px -> 32 samples), clamped to z15
  const tz = Math.max(0, Math.min(15, z - 3));
  const dz = z - tz;
  const tx = x >> dz, ty = y >> dz;
  const span = 256 / 2 ** dz;
  const px0 = (x - (tx << dz)) * span, py0 = (y - (ty << dz)) * span;
  const h = z >= 2 ? await fetchTerrain(tz, tx, ty) : null;
  const sample = h ? sampler(h, px0, py0, span) : () => 0;

  const n = seg + 1;
  const lon0 = (x / 2 ** z) * 360 - 180, lon1 = ((x + 1) / 2 ** z) * 360 - 180;
  const yLat0 = tileLat(y, z), yLat1 = tileLat(y + 1, z);
  const mercY0 = Math.log(Math.tan(Math.PI / 4 + yLat0 / 2)), mercY1 = Math.log(Math.tan(Math.PI / 4 + yLat1 / 2));
  const total = n * n + 4 * n; // + skirts
  const pos64 = new Float64Array(total * 3);
  const heights = new Float32Array(total);
  const uvs = new Float32Array(total * 2);
  const latlon = new Float32Array(total * 2);
  let minH = 1e9, maxH = -1e9;
  // tile size for skirt depth
  const tileMeters = (2 * Math.PI * A * Math.cos((yLat0 + yLat1) / 2)) / 2 ** z;
  const skirt = Math.min(5000, tileMeters * 0.03 + 20);

  const latAt = v => { const m = mercY0 + (mercY1 - mercY0) * v; return 2 * Math.atan(Math.exp(m)) - Math.PI / 2; };
  for (let j = 0; j < n; j++) {
    const v = j / seg; const lat = latAt(v);
    for (let i = 0; i < n; i++) {
      const u = i / seg; const lon = (lon0 + (lon1 - lon0) * u) * DEG;
      let hh = sample(u, v);
      const water = hh <= 0;
      if (water) hh = 0; // sea surface; bathymetry is kept in the 'height' attribute
      hh *= exaggeration;
      const k = j * n + i;
      ecef(lat, lon, hh, pos64, k * 3);
      heights[k] = water ? Math.min(sample(u, v), -0.5) : hh;
      uvs[k * 2] = u; uvs[k * 2 + 1] = v;
      latlon[k * 2] = lat / DEG; latlon[k * 2 + 1] = lon / DEG;
      if (hh < minH) minH = hh; if (hh > maxH) maxH = hh;
    }
  }
  // skirts: 4 edges
  let k = n * n;
  const edge = [];
  for (let i = 0; i < n; i++) edge.push(i);                       // top row (j=0)
  for (let j = 0; j < n; j++) edge.push(j * n + seg);             // right col
  for (let i = seg; i >= 0; i--) edge.push(seg * n + i);           // bottom row
  for (let j = seg; j >= 0; j--) edge.push(j * n);                 // left col
  const skirtIdx = [];
  for (let e = 0; e < 4; e++) {
    for (let t = 0; t < n; t++) {
      const src = edge[e * n + t];
      const lat = latlon[src * 2] * DEG, lon = latlon[src * 2 + 1] * DEG;
      const hh = Math.max(0, heights[src]) - skirt;
      ecef(lat, lon, hh, pos64, k * 3);
      heights[k] = heights[src]; uvs[k * 2] = uvs[src * 2]; uvs[k * 2 + 1] = uvs[src * 2 + 1];
      latlon[k * 2] = latlon[src * 2]; latlon[k * 2 + 1] = latlon[src * 2 + 1];
      skirtIdx.push([src, k]); k++;
    }
  }
  // centre (double) and relative float positions
  const c = [0, 0, 0];
  const mid = Math.floor(n / 2) * n + Math.floor(n / 2);
  c[0] = pos64[mid * 3]; c[1] = pos64[mid * 3 + 1]; c[2] = pos64[mid * 3 + 2];
  const pos = new Float32Array(total * 3);
  let radius = 0;
  for (let i = 0; i < total; i++) {
    const dx = pos64[i * 3] - c[0], dy = pos64[i * 3 + 1] - c[1], dz2 = pos64[i * 3 + 2] - c[2];
    pos[i * 3] = dx; pos[i * 3 + 1] = dy; pos[i * 3 + 2] = dz2;
    if (i < n * n) radius = Math.max(radius, Math.sqrt(dx * dx + dy * dy + dz2 * dz2));
  }
  // normals from the grid (central differences in double precision)
  const nor = new Float32Array(total * 3);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const kk = j * n + i;
    const l = j * n + Math.max(0, i - 1), r = j * n + Math.min(seg, i + 1);
    const u2 = Math.max(0, j - 1) * n + i, d = Math.min(seg, j + 1) * n + i;
    const ax = pos64[r * 3] - pos64[l * 3], ay = pos64[r * 3 + 1] - pos64[l * 3 + 1], az = pos64[r * 3 + 2] - pos64[l * 3 + 2];
    const bx = pos64[u2 * 3] - pos64[d * 3], by = pos64[u2 * 3 + 1] - pos64[d * 3 + 1], bz = pos64[u2 * 3 + 2] - pos64[d * 3 + 2];
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const L = Math.hypot(nx, ny, nz) || 1;
    // orient outward
    const px = pos64[kk * 3], py = pos64[kk * 3 + 1], pz = pos64[kk * 3 + 2];
    const sgn = nx * px + ny * py + nz * pz < 0 ? -1 : 1;
    nor[kk * 3] = (nx / L) * sgn; nor[kk * 3 + 1] = (ny / L) * sgn; nor[kk * 3 + 2] = (nz / L) * sgn;
  }
  for (const [src, dst] of skirtIdx) { nor[dst * 3] = nor[src * 3]; nor[dst * 3 + 1] = nor[src * 3 + 1]; nor[dst * 3 + 2] = nor[src * 3 + 2]; }

  // indices
  const idx = new Uint16Array(seg * seg * 6 + 4 * seg * 6);
  let q = 0;
  for (let j = 0; j < seg; j++) for (let i = 0; i < seg; i++) {
    const a = j * n + i, b = a + 1, c2 = a + n, d = c2 + 1;
    idx[q++] = a; idx[q++] = c2; idx[q++] = b; idx[q++] = b; idx[q++] = c2; idx[q++] = d;
  }
  for (let e = 0; e < 4; e++) for (let t = 0; t < seg; t++) {
    const [a, as] = skirtIdx[e * n + t], [b, bs] = skirtIdx[e * n + t + 1];
    idx[q++] = a; idx[q++] = b; idx[q++] = as; idx[q++] = b; idx[q++] = bs; idx[q++] = as;
  }
  // keep a small height grid for CPU queries (camera collision, placing objects)
  const grid = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) grid[i] = Math.max(0, heights[i]);
  return { id, center: c, radius, minH, maxH, pos, nor, uvs, latlon, heights, idx, grid, hasTerrain: !!h };
}

self.onmessage = async e => {
  const res = await build(e.data);
  self.postMessage(res, [res.pos.buffer, res.nor.buffer, res.uvs.buffer, res.latlon.buffer, res.heights.buffer, res.idx.buffer, res.grid.buffer]);
};
