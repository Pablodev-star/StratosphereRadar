// Runway designation characters, drawn as stroke polygons following the proportions of the
// ICAO Annex 14 / FAA AC 150/5340-1 runway numeral forms (block characters, uniform strokes).
// Glyph space: width 1 x height 1.6 (scaled so that height = 9 m ICAO / 18 m FAA).
// Each glyph is a list of polylines; strokes are expanded to rectangles + round joins.
const A = (cx, cy, rx, ry, a0, a1, n = 10) => { const p = []; for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; p.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]); } return p; };
const PI = Math.PI;
export const GLYPHS = {
  '0': [[...A(0.5, 1.15, 0.38, 0.33, PI, 0), [0.88, 0.45], ...A(0.5, 0.45, 0.38, 0.33, 0, -PI), [0.12, 1.15]]],
  '1': [[[0.3, 1.35], [0.55, 1.52], [0.55, 0.08]], [[0.25, 0.08], [0.85, 0.08]]],
  '2': [[...A(0.5, 1.15, 0.38, 0.33, PI * 0.95, -PI * 0.25), [0.12, 0.08], [0.9, 0.08]]],
  '3': [[...A(0.5, 1.2, 0.36, 0.3, PI * 0.9, -PI * 0.5), [0.45, 0.9]], [...A(0.5, 0.45, 0.38, 0.37, PI * 0.5, -PI * 0.92)]],
  '4': [[[0.68, 0.08], [0.68, 1.52], [0.1, 0.5], [0.92, 0.5]]],
  '5': [[[0.85, 1.52], [0.18, 1.52], [0.14, 0.88], ...A(0.48, 0.5, 0.4, 0.42, PI * 0.72, -PI * 0.88)]],
  '6': [[...A(0.52, 1.15, 0.36, 0.33, PI * 0.15, PI), [0.12, 0.5], ...A(0.5, 0.5, 0.38, 0.42, PI, -PI, 20)]],
  '7': [[[0.1, 1.52], [0.9, 1.52], [0.35, 0.08]]],
  '8': [[...A(0.5, 1.18, 0.33, 0.32, -PI / 2, PI * 1.5, 20)], [...A(0.5, 0.45, 0.38, 0.38, PI / 2, PI * 2.5, 20)]],
  '9': [[...A(0.48, 0.45, 0.36, 0.33, PI * 1.15, PI * 2), [0.88, 1.1], ...A(0.5, 1.1, 0.38, 0.42, 0, PI * 2, 20)]],
  L: [[[0.15, 1.52], [0.15, 0.08], [0.88, 0.08]]],
  R: [[[0.15, 0.08], [0.15, 1.52], [0.55, 1.52], ...A(0.55, 1.15, 0.33, 0.37, PI / 2, -PI / 2), [0.15, 0.78]], [[0.5, 0.78], [0.88, 0.08]]],
  C: [[...A(0.52, 0.8, 0.38, 0.72, PI * 0.25, PI * 1.75, 16)]],
};
export const STROKE = 0.17; // stroke width in glyph units

// Expand a glyph into triangles (array of [x,y]) for a given transform function
export function glyphTriangles(ch, emit) {
  const g = GLYPHS[ch]; if (!g) return;
  const w = STROKE / 2;
  for (const line of g) {
    for (let i = 0; i < line.length - 1; i++) {
      const [x0, y0] = line[i], [x1, y1] = line[i + 1];
      const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy) || 1;
      const nx = (-dy / L) * w, ny = (dx / L) * w;
      emit([x0 + nx, y0 + ny], [x0 - nx, y0 - ny], [x1 + nx, y1 + ny]);
      emit([x1 + nx, y1 + ny], [x0 - nx, y0 - ny], [x1 - nx, y1 - ny]);
    }
    // joints
    for (const [x, y] of line) for (let k = 0; k < 6; k++) {
      const a0 = (k / 6) * 2 * PI, a1 = ((k + 1) / 6) * 2 * PI;
      emit([x, y], [x + Math.cos(a0) * w, y + Math.sin(a0) * w], [x + Math.cos(a1) * w, y + Math.sin(a1) * w]);
    }
  }
}
