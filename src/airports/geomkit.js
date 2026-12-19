// Small geometry kit for draped ground features in a local ENU frame.
import * as THREE from 'three';
import earcut from 'earcut';

export class TriBuf {
  constructor() { this.pos = []; this.col = []; this.nor = []; this.uv = []; this.win = []; }
  tri(a, b, c, col, n = null, uvs = null, w = 0) {
    this.pos.push(...a, ...b, ...c);
    for (let i = 0; i < 3; i++) this.col.push(col[0], col[1], col[2]);
    if (n) for (let i = 0; i < 3; i++) this.nor.push(n[0], n[1], n[2]);
    else this.nor.push(0, 0, 1, 0, 0, 1, 0, 0, 1);
    if (uvs) this.uv.push(...uvs); else this.uv.push(0, 0, 0, 0, 0, 0);
    this.win.push(w, w, w);
  }
  get empty() { return this.pos.length === 0; }
  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('window', new THREE.Float32BufferAttribute(this.win, 1));
    g.computeBoundingSphere();
    return g;
  }
}

// Draped primitives. zf(e, n) returns local height.
export function drapeTri(buf, a, b, c, col, zf, lift, maxEdge = 30, depth = 0) {
  const d = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  const e1 = d(a, b), e2 = d(b, c), e3 = d(c, a), m = Math.max(e1, e2, e3);
  if (m > maxEdge && depth < 7) {
    const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    if (m === e1) { const x = mid(a, b); drapeTri(buf, a, x, c, col, zf, lift, maxEdge, depth + 1); drapeTri(buf, x, b, c, col, zf, lift, maxEdge, depth + 1); }
    else if (m === e2) { const x = mid(b, c); drapeTri(buf, a, b, x, col, zf, lift, maxEdge, depth + 1); drapeTri(buf, a, x, c, col, zf, lift, maxEdge, depth + 1); }
    else { const x = mid(c, a); drapeTri(buf, a, b, x, col, zf, lift, maxEdge, depth + 1); drapeTri(buf, x, b, c, col, zf, lift, maxEdge, depth + 1); }
    return;
  }
  buf.tri([a[0], a[1], zf(a[0], a[1]) + lift], [b[0], b[1], zf(b[0], b[1]) + lift], [c[0], c[1], zf(c[0], c[1]) + lift], col);
}

export function polygon(buf, rings, col, zf, lift, maxEdge = 40) {
  const flat = [], holes = [];
  rings.forEach((r, i) => { if (i > 0) holes.push(flat.length / 2); for (const p of r) flat.push(p[0], p[1]); });
  const idx = earcut(flat, holes.length ? holes : null);
  for (let i = 0; i < idx.length; i += 3) {
    const P = k => [flat[idx[k] * 2], flat[idx[k] * 2 + 1]];
    const a = P(i), b = P(i + 1), c = P(i + 2);
    // ensure CCW (up-facing)
    const cr = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (cr >= 0) drapeTri(buf, a, b, c, col, zf, lift, maxEdge); else drapeTri(buf, a, c, b, col, zf, lift, maxEdge);
  }
}

// oriented rectangle: centre c, unit axis u, length L along u, width W across
export function rect(buf, c, u, L, W, col, zf, lift, seg = 25) {
  const v = [-u[1], u[0]];
  const n = Math.max(1, Math.ceil(L / seg));
  for (let i = 0; i < n; i++) {
    const t0 = -L / 2 + (L * i) / n, t1 = -L / 2 + (L * (i + 1)) / n;
    const p = (t, s) => [c[0] + u[0] * t + v[0] * s, c[1] + u[1] * t + v[1] * s];
    const a = p(t0, -W / 2), b = p(t1, -W / 2), cc = p(t1, W / 2), d = p(t0, W / 2);
    for (const [x, y, z] of [[a, b, cc], [a, cc, d]]) buf.tri([x[0], x[1], zf(x[0], x[1]) + lift], [y[0], y[1], zf(y[0], y[1]) + lift], [z[0], z[1], zf(z[0], z[1]) + lift], col);
  }
}

// thick polyline with round joins
export function strip(buf, pts, W, col, zf, lift, seg = 20, dash = null) {
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy); if (L < 0.01) continue;
    const u = [dx / L, dy / L];
    if (dash) {
      const [on, off] = dash;
      for (let t = 0; t < L; t += on + off) {
        const l = Math.min(on, L - t);
        rect(buf, [a[0] + u[0] * (t + l / 2), a[1] + u[1] * (t + l / 2)], u, l, W, col, zf, lift, seg);
      }
    } else rect(buf, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], u, L, W, col, zf, lift, seg);
    if (i > 0 && !dash) disc(buf, a, W / 2, col, zf, lift);
  }
}
export function disc(buf, c, r, col, zf, lift, n = 10) {
  for (let k = 0; k < n; k++) {
    const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
    const p0 = [c[0] + Math.cos(a0) * r, c[1] + Math.sin(a0) * r], p1 = [c[0] + Math.cos(a1) * r, c[1] + Math.sin(a1) * r];
    buf.tri([c[0], c[1], zf(c[0], c[1]) + lift], [p0[0], p0[1], zf(p0[0], p0[1]) + lift], [p1[0], p1[1], zf(p1[0], p1[1]) + lift], col);
  }
}

// polyline resampling helpers
export function polyLength(p) { let L = 0; for (let i = 1; i < p.length; i++) L += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); return L; }
export function samplePoly(p, step, cb) {
  let acc = 0, next = 0;
  for (let i = 1; i < p.length; i++) {
    const a = p[i - 1], b = p[i], L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L === 0) continue;
    while (next <= acc + L) {
      const t = (next - acc) / L;
      cb([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], [(b[0] - a[0]) / L, (b[1] - a[1]) / L]);
      next += step;
    }
    acc += L;
  }
}
// offset polyline (for edges)
export function offsetPoly(p, d) {
  return p.map((q, i) => {
    const a = p[Math.max(0, i - 1)], b = p[Math.min(p.length - 1, i + 1)];
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    return [q[0] - (dy / L) * d, q[1] + (dx / L) * d];
  });
}
export function pointInPoly(pt, ring) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
}
export function closestOnPoly(pt, p) {
  let best = null, bd = Infinity;
  for (let i = 1; i < p.length; i++) {
    const a = p[i - 1], b = p[i], dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / L2));
    const q = [a[0] + dx * t, a[1] + dy * t], d = Math.hypot(pt[0] - q[0], pt[1] - q[1]);
    if (d < bd) { bd = d; best = { q, d, dir: [dx / Math.sqrt(L2), dy / Math.sqrt(L2)], i }; }
  }
  return best;
}

// Extruded building (walls flagged as windows for night lighting)
export function extrude(buf, ring, z0f, height, wallCol, roofCol, windows = 1, floorH = 4) {
  // ring in EN, CCW enforced
  let area = 0; for (let i = 0; i < ring.length; i++) { const a = ring[i], b = ring[(i + 1) % ring.length]; area += a[0] * b[1] - b[0] * a[1]; }
  const r = area < 0 ? [...ring].reverse() : ring;
  let base = Infinity; for (const p of r) base = Math.min(base, z0f(p[0], p[1]));
  const top = base + height;
  let u = 0;
  for (let i = 0; i < r.length; i++) {
    const a = r[i], b = r[(i + 1) % r.length];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L < 0.05) continue;
    const n = [(b[1] - a[1]) / L, -(b[0] - a[0]) / L, 0];
    const za = z0f(a[0], a[1]) - 1, zb = z0f(b[0], b[1]) - 1;
    const u0 = u / 3.6, u1 = (u + L) / 3.6, v1 = height / floorH;
    buf.tri([a[0], a[1], za], [b[0], b[1], zb], [b[0], b[1], top], wallCol, n, [u0, 0, u1, 0, u1, v1], windows);
    buf.tri([a[0], a[1], za], [b[0], b[1], top], [a[0], a[1], top], wallCol, n, [u0, 0, u1, v1, u0, v1], windows);
    u += L;
  }
  const flat = []; for (const p of r) flat.push(p[0], p[1]);
  const idx = earcut(flat);
  for (let i = 0; i < idx.length; i += 3) {
    const P = k => [flat[idx[k] * 2], flat[idx[k] * 2 + 1], top];
    buf.tri(P(i), P(i + 1), P(i + 2), roofCol, [0, 0, 1]);
  }
  return top;
}
