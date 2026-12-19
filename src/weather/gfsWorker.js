// Loads one GFS forecast hour from NOAA's open data bucket on AWS (byte-range requests driven by the
// .idx inventory, so only the fields we need are downloaded) and packs them for the GPU.
import { decodeGrib2 } from './grib2.js';
import { LEVELS, NLAYERS } from './gfsSpec.js';


const hFromPa = p => 44330.8 * (1 - Math.pow(Math.max(p, 1) / 101325, 0.190263));

// layer slots: [layer, channel]
const F2D = [
  ['LCDC:low cloud layer', 0, 0, v => v / 100], ['MCDC:middle cloud layer', 0, 1, v => v / 100], ['HCDC:high cloud layer', 0, 2, v => v / 100],
  ['TCDC:convective cloud layer', 0, 3, v => v / 100],
  ['PRES:convective cloud bottom level', 1, 0, hFromPa, -1], ['PRES:convective cloud top level', 1, 1, hFromPa, -1],
  ['CAPE:surface', 1, 2], ['REFC:entire atmosphere', 1, 3],
  ['PRATE:surface', 2, 0, v => v * 3600], ['CPRAT:surface', 2, 1, v => v * 3600], ['TMP:2 m above ground', 2, 2, v => v - 273.15], ['HGT:0C isotherm', 2, 3],
  ['UGRD:10 m above ground', 3, 0], ['VGRD:10 m above ground', 3, 1], ['UGRD:850 mb', 3, 2], ['VGRD:850 mb', 3, 3],
  ['UGRD:500 mb', 4, 0], ['VGRD:500 mb', 4, 1], ['UGRD:250 mb', 4, 2], ['VGRD:250 mb', 4, 3],
  ['PRES:low cloud bottom level', 5, 0, hFromPa, -1], ['VIS:surface', 5, 1], ['PRMSL:mean sea level', 5, 2, v => v / 100], ['HGT:cloud ceiling', 5, 3, v => v, -1],
];


function parseIdx(text) {
  const lines = text.trim().split('\n').map(l => l.split(':'));
  return lines.map((p, i) => ({ start: +p[1], end: i + 1 < lines.length ? +lines[i + 1][1] - 1 : null, key: p[3] + ':' + p[4], desc: p[5] || '' }));
}
// prefer instantaneous values, fall back to time-averaged ones
function find(inv, key) {
  const c = inv.filter(e => e.key === key);
  return c.find(e => !/ave|acc|max|min/.test(e.desc)) || c[0];
}

const f2h = new Float32Array(1), u2h = new Uint32Array(f2h.buffer);
function toHalf(v) {
  f2h[0] = v; const x = u2h[0];
  const s = (x >>> 16) & 0x8000; let e = ((x >>> 23) & 0xff) - 112; const m = x & 0x7fffff;
  if (e <= 0) return s; if (e >= 31) return s | 0x7bff;
  return s | (e << 10) | (m >>> 13);
}

async function getRange(url, e) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { headers: { Range: `bytes=${e.start}-${e.end ?? ''}` } });
      if (r.ok || r.status === 206) return new Uint8Array(await r.arrayBuffer());
    } catch { }
    await new Promise(res => setTimeout(res, 800 * (attempt + 1)));
  }
  throw new Error('range fetch failed');
}

async function pool(tasks, n) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < tasks.length) { const k = i++; out[k] = await tasks[k](); } }));
  return out;
}

self.onmessage = async ({ data }) => {
  const { id, url } = data;
  try {
    const inv = parseIdx(await (await fetch(url + '.idx')).text());
    let grid = null;
    const tasks = [];
    let cov = null, layers = null, layersF = null;
    const ensure = g => {
      if (grid) return; grid = g;
      const n = g.ni * g.nj;
      cov = new Uint8Array(n * LEVELS.length);
      layersF = new Float32Array(n * 4 * NLAYERS);
    };
    LEVELS.forEach((L, li) => {
      const e = find(inv, `TCDC:${L} mb`); if (!e) return;
      tasks.push(async () => {
        const { grid: g, values } = decodeGrib2(await getRange(url, e)); ensure(g);
        const n = g.ni * g.nj, off = li * n;
        const f = new Float32Array(n);
        for (let i = 0; i < n; i++) { const v = values[i]; f[i] = v === v ? Math.min(100, Math.max(0, v)) : 0; }
        // light gaussian smoothing ([1 2 1] each axis, longitude wraps): the model's cloud fraction is
        // nearly binary per cell and would otherwise show the grid as staircase contours
        const t = new Float32Array(n), W = g.ni, Hh = g.nj;
        for (let j = 0; j < Hh; j++) for (let i = 0; i < W; i++) { const r = j * W; t[r + i] = (f[r + (i + W - 1) % W] + 2 * f[r + i] + f[r + (i + 1) % W]) * 0.25; }
        for (let j = 0; j < Hh; j++) for (let i = 0; i < W; i++) { const a = Math.max(0, j - 1), b = Math.min(Hh - 1, j + 1); f[j * W + i] = (t[a * W + i] + 2 * t[j * W + i] + t[b * W + i]) * 0.25; }
        for (let i = 0; i < n; i++) cov[off + i] = Math.round(f[i] * 2.55);
      });
    });
    for (const [key, layer, ch, conv, missing = 0] of F2D) {
      const e = find(inv, key); if (!e) continue;
      tasks.push(async () => {
        const { grid: g, values } = decodeGrib2(await getRange(url, e)); ensure(g);
        const n = g.ni * g.nj, base = layer * n * 4;
        for (let i = 0; i < n; i++) { const v = values[i]; layersF[base + i * 4 + ch] = v === v ? (conv ? conv(v) : v) : missing; }
      });
    }
    await pool(tasks, 6);
    if (!grid) throw new Error('no fields');
    layers = new Uint16Array(layersF.length);
    for (let i = 0; i < layersF.length; i++) layers[i] = toHalf(layersF[i]);
    self.postMessage({ id, ok: true, ni: grid.ni, nj: grid.nj, cov, layers, layersF }, [cov.buffer, layers.buffer, layersF.buffer]);
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e.message || e) });
  }
};
