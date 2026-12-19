// Minimal GRIB2 decoder for NOAA GFS products: grid template 3.0 (regular lat/lon), product
// template 4.x, data representation templates 5.0 (simple packing) and 5.3 (complex packing with
// spatial differencing) and optional bitmaps. Returns Float32Array values (NaN = missing).

class Bits {
  constructor(buf, byteOff) { this.b = buf; this.pos = byteOff * 8; }
  read(n) {
    let v = 0;
    while (n > 0) {
      const byte = this.b[this.pos >> 3], bitOff = this.pos & 7, take = Math.min(8 - bitOff, n);
      v = v * (1 << take) + ((byte >> (8 - bitOff - take)) & ((1 << take) - 1));
      this.pos += take; n -= take;
    }
    return v;
  }
  align() { this.pos = (this.pos + 7) & ~7; }
}

const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const u32 = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const s16 = (b, o) => { const v = u16(b, o); return v & 0x8000 ? -(v & 0x7fff) : v; };
const f32 = (b, o) => new DataView(b.buffer, b.byteOffset + o, 4).getFloat32(0, false);
const sN = (b, o, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + b[o + i]; const top = 2 ** (8 * n - 1); return v >= top ? -(v - top) : v; };

export function decodeGrib2(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b[0] !== 0x47 || b[1] !== 0x52 || b[2] !== 0x49 || b[3] !== 0x42) throw new Error('not GRIB');
  let o = 16;
  let grid = null, drs = null, bitmap = null, data = null, nPoints = 0;
  while (o < b.length - 4) {
    if (b[o] === 0x37 && b[o + 1] === 0x37 && b[o + 2] === 0x37 && b[o + 3] === 0x37) break;
    const len = u32(b, o), sec = b[o + 4];
    if (sec === 3) {
      nPoints = u32(b, o + 6);
      const tmpl = u16(b, o + 12);
      if (tmpl !== 0) throw new Error('grid template ' + tmpl);
      const t = o + 14;
      grid = { ni: u32(b, t + 16), nj: u32(b, t + 20), la1: sN(b, t + 32, 4) / 1e6, lo1: sN(b, t + 36, 4) / 1e6, la2: sN(b, t + 41, 4) / 1e6, lo2: sN(b, t + 45, 4) / 1e6, scan: b[t + 57] };
    } else if (sec === 5) {
      drs = { n: u32(b, o + 5), tmpl: u16(b, o + 9), R: f32(b, o + 11), E: s16(b, o + 15), D: s16(b, o + 17), nbits: b[o + 19] };
      if (drs.tmpl === 3 || drs.tmpl === 2) {
        Object.assign(drs, {
          split: b[o + 21], mm: b[o + 22], miss1: u32(b, o + 23), miss2: u32(b, o + 27), NG: u32(b, o + 31),
          wRef: b[o + 35], wBits: b[o + 36], lRef: u32(b, o + 37), lInc: b[o + 41], lLast: u32(b, o + 42), lBits: b[o + 46],
          order: drs.tmpl === 3 ? b[o + 47] : 0, extra: drs.tmpl === 3 ? b[o + 48] : 0,
        });
      }
    } else if (sec === 6) {
      if (b[o + 5] === 0) bitmap = b.subarray(o + 6, o + len);
    } else if (sec === 7) {
      data = b.subarray(o + 5, o + len);
    }
    o += len;
  }
  if (!drs || !data) throw new Error('incomplete GRIB message');
  const ref = drs.R, bs = 2 ** drs.E, ds = 10 ** -drs.D;
  const packed = new Float64Array(drs.n); // packed integers (or NaN missing)
  if (drs.tmpl === 0) {
    const br = new Bits(data, 0);
    for (let i = 0; i < drs.n; i++) packed[i] = drs.nbits ? br.read(drs.nbits) : 0;
  } else if (drs.tmpl === 2 || drs.tmpl === 3) {
    const br = new Bits(data, 0);
    let ival1 = 0, ival2 = 0, minsd = 0;
    if (drs.tmpl === 3 && drs.order > 0) {
      const nb = drs.extra;
      ival1 = sN(data, 0, nb); if (drs.order === 2) ival2 = sN(data, nb, nb);
      minsd = sN(data, nb * drs.order, nb);
      br.pos = nb * (drs.order + 1) * 8;
    }
    const NG = drs.NG;
    const gref = new Float64Array(NG), gw = new Uint8Array(NG), gl = new Uint32Array(NG);
    for (let g = 0; g < NG; g++) gref[g] = drs.nbits ? br.read(drs.nbits) : 0;
    br.align();
    for (let g = 0; g < NG; g++) gw[g] = (drs.wBits ? br.read(drs.wBits) : 0) + drs.wRef;
    br.align();
    for (let g = 0; g < NG; g++) gl[g] = drs.lRef + (drs.lBits ? br.read(drs.lBits) : 0) * drs.lInc;
    gl[NG - 1] = drs.lLast;
    br.align();
    let k = 0;
    const mm = drs.mm;
    for (let g = 0; g < NG; g++) {
      const w = gw[g], L = gl[g], r = gref[g];
      if (w === 0) {
        const miss = mm >= 1 && r === 2 ** drs.nbits - 1 ? NaN : mm === 2 && r === 2 ** drs.nbits - 2 ? NaN : r;
        for (let i = 0; i < L; i++) packed[k++] = miss;
      } else {
        const m1 = 2 ** w - 1, m2 = 2 ** w - 2;
        for (let i = 0; i < L; i++) {
          const v = br.read(w);
          packed[k++] = (mm >= 1 && v === m1) || (mm === 2 && v === m2) ? NaN : v + r;
        }
      }
    }
    if (drs.tmpl === 3 && drs.order > 0) {
      // undo spatial differencing over the non-missing values
      let n = 0, p1 = 0, p2 = 0;
      for (let i = 0; i < k; i++) {
        const v = packed[i]; if (v !== v) continue;
        let x;
        if (drs.order === 1) { x = n === 0 ? ival1 : v + minsd + p1; }
        else { x = n === 0 ? ival1 : n === 1 ? ival2 : v + minsd + 2 * p1 - p2; }
        packed[i] = x; p2 = p1; p1 = x; n++;
      }
    }
  } else throw new Error('data template ' + drs.tmpl + ' not supported');
  // scale + bitmap expansion
  const out = new Float32Array(nPoints || drs.n);
  if (bitmap) {
    let k = 0;
    for (let i = 0; i < out.length; i++) {
      const bit = (bitmap[i >> 3] >> (7 - (i & 7))) & 1;
      if (bit) { const v = packed[k++]; out[i] = v !== v ? NaN : (ref + v * bs) * ds; } else out[i] = NaN;
    }
  } else for (let i = 0; i < out.length; i++) { const v = packed[i]; out[i] = v !== v ? NaN : (ref + v * bs) * ds; }
  return { grid, values: out };
}
