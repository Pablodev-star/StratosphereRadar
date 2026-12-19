// Procedural top-down aircraft silhouettes (white, tinted in the shader).
export const ICONS = ['narrow', 'wide', 'quad', 'bizjet', 'turboprop', 'light', 'heli', 'glider', 'ground'];
const S = 128;

function plane(g, { span = 0.92, sweep = 0.16, chord = 0.17, wingY = 0.48, fus = 0.09, len = 0.94, tail = 0.36, tailSweep = 0.1, engines = 2, engOut = [0.22, 0.38], rearEng = false, prop = false }) {
  const c = S / 2;
  g.beginPath();
  // fuselage
  const top = c - (len * S) / 2, bot = c + (len * S) / 2, w = (fus * S) / 2;
  g.moveTo(c, top);
  g.bezierCurveTo(c + w, top + w * 0.6, c + w, top + w * 2, c + w, top + w * 3);
  g.lineTo(c + w * 0.9, bot - w * 2); g.quadraticCurveTo(c + w * 0.4, bot, c, bot);
  g.quadraticCurveTo(c - w * 0.4, bot, c - w * 0.9, bot - w * 2);
  g.lineTo(c - w, top + w * 3); g.bezierCurveTo(c - w, top + w * 2, c - w, top + w * 0.6, c, top);
  g.fill();
  // wings
  const wy = wingY * S, hs = (span * S) / 2, ch = chord * S, sw = sweep * S;
  for (const s of [-1, 1]) {
    g.beginPath(); g.moveTo(c + s * w * 0.8, wy - ch * 0.15); g.lineTo(c + s * hs, wy + sw); g.lineTo(c + s * hs, wy + sw + ch * 0.28);
    g.lineTo(c + s * w * 0.8, wy + ch); g.closePath(); g.fill();
    // stabiliser
    const ty = bot - S * 0.1, ts = (tail * S) / 2;
    g.beginPath(); g.moveTo(c + s * w * 0.5, ty - S * 0.03); g.lineTo(c + s * ts, ty + tailSweep * S * 0.6); g.lineTo(c + s * ts, ty + tailSweep * S * 0.6 + S * 0.05);
    g.lineTo(c + s * w * 0.5, ty + S * 0.06); g.closePath(); g.fill();
  }
  // engines
  g.save();
  if (rearEng) {
    for (const s of [-1, 1]) { g.beginPath(); g.ellipse(c + s * (w + S * 0.035), bot - S * 0.24, S * 0.03, S * 0.075, 0, 0, 7); g.fill(); }
  } else {
    const per = engines / 2;
    for (let i = 0; i < per; i++) for (const s of [-1, 1]) {
      const ex = engOut[i] * hs, ey = wy + (sweep * S) * (engOut[i]) - S * 0.02;
      if (prop) { g.fillRect(c + s * ex - S * 0.09, ey - S * 0.065, S * 0.18, S * 0.012); g.beginPath(); g.ellipse(c + s * ex, ey, S * 0.025, S * 0.07, 0, 0, 7); g.fill(); }
      else { g.beginPath(); g.ellipse(c + s * ex, ey, S * 0.03, S * 0.07, 0, 0, 7); g.fill(); }
    }
  }
  g.restore();
}

export function buildIconAtlas() {
  const cv = document.createElement('canvas'); cv.width = S * ICONS.length; cv.height = S;
  const g = cv.getContext('2d');
  ICONS.forEach((name, i) => {
    g.save(); g.translate(i * S, 0);
    g.fillStyle = '#fff'; g.strokeStyle = '#fff';
    switch (name) {
      case 'narrow': plane(g, {}); break;
      case 'wide': plane(g, { span: 0.98, fus: 0.11, chord: 0.2, sweep: 0.2, engOut: [0.28] }); break;
      case 'quad': plane(g, { span: 0.98, fus: 0.11, chord: 0.2, sweep: 0.2, engines: 4, engOut: [0.25, 0.5] }); break;
      case 'bizjet': plane(g, { span: 0.78, fus: 0.08, sweep: 0.12, wingY: 0.52, rearEng: true, tail: 0.3 }); break;
      case 'turboprop': plane(g, { span: 0.96, sweep: 0.0, chord: 0.12, wingY: 0.42, prop: true, engOut: [0.3], tailSweep: 0.05 }); break;
      case 'light': plane(g, { span: 0.95, sweep: 0, chord: 0.13, wingY: 0.38, fus: 0.1, len: 0.72, engines: 0, tail: 0.34, tailSweep: 0 }); g.fillRect(S / 2 - S * 0.12, S * 0.13, S * 0.24, S * 0.015); break;
      case 'heli': {
        g.beginPath(); g.ellipse(S / 2, S * 0.45, S * 0.11, S * 0.18, 0, 0, 7); g.fill(); g.fillRect(S / 2 - 3, S * 0.55, 6, S * 0.38); g.fillRect(S / 2 - S * 0.08, S * 0.88, S * 0.16, 5);
        g.lineWidth = 5; g.beginPath(); g.moveTo(S * 0.1, S * 0.12); g.lineTo(S * 0.9, S * 0.78); g.moveTo(S * 0.9, S * 0.12); g.lineTo(S * 0.1, S * 0.78); g.stroke(); break;
      }
      case 'glider': plane(g, { span: 1.0, sweep: 0, chord: 0.07, wingY: 0.4, fus: 0.06, engines: 0, tail: 0.26, tailSweep: 0 }); break;
      case 'ground': g.beginPath(); g.roundRect(S * 0.3, S * 0.2, S * 0.4, S * 0.6, 12); g.fill(); break;
    }
    g.restore();
  });
  return cv;
}
