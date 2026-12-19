// Direct DEM sampling (AWS Terrain Tiles, Terrarium) independent of the globe's LOD, used to drape
// airports/roads exactly on the terrain.
import { lonToTileX, latToTileY } from './geo.js';
const URL_T = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const tiles = new Map();

async function loadTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (tiles.has(key)) return tiles.get(key);
  const p = (async () => {
    try {
      const r = await fetch(URL_T.replace('{z}', z).replace('{x}', x).replace('{y}', y));
      const bmp = await createImageBitmap(await r.blob());
      const c = new OffscreenCanvas(256, 256); const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(bmp, 0, 0);
      const d = g.getImageData(0, 0, 256, 256).data;
      const h = new Float32Array(65536);
      for (let i = 0; i < 65536; i++) h[i] = Math.max(0, d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768);
      return h;
    } catch { return null; }
  })();
  tiles.set(key, p);
  return p;
}

export class DEM {
  constructor(z = 14) { this.z = z; this.loaded = new Map(); }
  async load(lat0, lon0, lat1, lon1) {
    const z = this.z;
    const x0 = Math.floor(lonToTileX(lon0, z)), x1 = Math.floor(lonToTileX(lon1, z));
    const y0 = Math.floor(latToTileY(lat1, z)), y1 = Math.floor(latToTileY(lat0, z));
    const jobs = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) jobs.push(loadTile(z, x, y).then(h => this.loaded.set(`${x}/${y}`, h)));
    await Promise.all(jobs);
    return this;
  }
  sample(lat, lon) {
    const z = this.z;
    const fx = lonToTileX(lon, z), fy = latToTileY(lat, z);
    const x = Math.floor(fx), y = Math.floor(fy);
    const h = this.loaded.get(`${x}/${y}`);
    if (!h) return null;
    const px = Math.min(255, Math.max(0, (fx - x) * 256 - 0.5)), py = Math.min(255, Math.max(0, (fy - y) * 256 - 0.5));
    const i0 = Math.floor(px), j0 = Math.floor(py), i1 = Math.min(255, i0 + 1), j1 = Math.min(255, j0 + 1), tx = px - i0, ty = py - j0;
    return (h[j0 * 256 + i0] * (1 - tx) + h[j0 * 256 + i1] * tx) * (1 - ty) + (h[j1 * 256 + i0] * (1 - tx) + h[j1 * 256 + i1] * tx) * ty;
  }
}
