// Procedural 3D aircraft built from type dimensions (fuselage, swept wings, tailplane, fin,
// nacelles/props/rotor) with a livery texture. Local frame: +X right wing, +Y up, -Z nose.
import * as THREE from 'three';
import { litMaterial } from '../render/litMaterial.js';
import { LIVERIES } from './aircraftTypes.js';

const cache = new Map();

function liveryTexture(prefix) {
  const [c1, c2] = LIVERIES[prefix] || ['#ffffff', '#3a4a66'];
  const cv = document.createElement('canvas'); cv.width = 512; cv.height = 256;
  const g = cv.getContext('2d');
  g.fillStyle = '#f4f5f7'; g.fillRect(0, 0, 512, 256);
  // belly (v around circumference: 0..1 = 0..2pi, x along length nose->tail)
  g.fillStyle = '#c9ccd2'; g.fillRect(0, 96, 512, 64);
  g.fillStyle = c1; g.fillRect(0, 150, 512, 10); g.fillRect(380, 0, 132, 256);
  if (c2 && c2 !== '#ffffff') { g.fillStyle = c2; g.fillRect(0, 160, 512, 4); }
  // windows (cheat line both sides)
  g.fillStyle = '#1a2230';
  for (let x = 70; x < 380; x += 7) { g.fillRect(x, 186, 4, 7); g.fillRect(x, 63, 4, 7); }
  g.fillRect(14, 180, 22, 14); g.fillRect(14, 62, 22, 14); // cockpit
  const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}

function wingGeom(rootX, span, rootChord, tipChord, sweepDeg, dihedralDeg, thick, sign) {
  // returns triangles for one wing (simple thick plate with taper, sweep and dihedral)
  const sw = Math.tan(sweepDeg * Math.PI / 180), dh = Math.tan(dihedralDeg * Math.PI / 180);
  const pts = [
    [rootX, 0, 0], [rootX + span, dh * span, span * sw], // leading edge root -> tip (z grows aft)
  ];
  const le0 = new THREE.Vector3(sign * rootX, 0, 0), le1 = new THREE.Vector3(sign * (rootX + span), dh * span, span * sw);
  const te0 = le0.clone().add(new THREE.Vector3(0, 0, rootChord)), te1 = le1.clone().add(new THREE.Vector3(0, 0, tipChord));
  const t0 = thick * rootChord, t1 = thick * tipChord;
  const v = [
    le0.clone().add(new THREE.Vector3(0, t0 / 2, 0)), le1.clone().add(new THREE.Vector3(0, t1 / 2, 0)), te1.clone(), te0.clone(),
    le0.clone().add(new THREE.Vector3(0, -t0 / 2, 0)), le1.clone().add(new THREE.Vector3(0, -t1 / 2, 0)),
  ];
  const tri = [[0, 1, 2], [0, 2, 3], [4, 3, 2], [4, 2, 5], [0, 4, 5], [0, 5, 1], [1, 5, 2], [0, 3, 4]];
  const pos = [];
  for (const t of tri) { const o = sign > 0 ? t : [t[0], t[2], t[1]]; for (const k of o) pos.push(v[k].x, v[k].y, v[k].z); }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(pos.length / 3 * 2).fill(0.99), 2));
  return g;
}

function merge(geoms) {
  let n = 0; for (const g of geoms) n += g.attributes.position.count;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), uv = new Float32Array(n * 2);
  let o = 0;
  for (let g of geoms) {
    if (g.index) g = g.toNonIndexed();
    pos.set(g.attributes.position.array, o * 3); nor.set(g.attributes.normal.array, o * 3);
    if (g.attributes.uv) uv.set(g.attributes.uv.array, o * 2);
    o += g.attributes.position.count;
  }
  const m = new THREE.BufferGeometry();
  m.setAttribute('position', new THREE.BufferAttribute(pos, 3)); m.setAttribute('normal', new THREE.BufferAttribute(nor, 3)); m.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return m;
}

export function buildAircraft(info, airline) {
  const key = `${info.len}|${info.span}|${info.kind}|${info.eng}|${info.mount}|${airline}`;
  if (cache.has(key)) return cache.get(key).clone();
  const { len, span, h, eng, kind, mount } = info;
  const group = new THREE.Group();
  const heli = kind === 'H';
  const R = heli ? len * 0.11 : Math.max(0.6, len * (len > 50 ? 0.048 : 0.052));
  // ---------------- fuselage (lathe along -Z)
  const prof = [];
  const N = 28;
  for (let i = 0; i <= N; i++) {
    const t = i / N; // 0 nose -> 1 tail
    let r;
    if (t < 0.12) r = R * Math.sqrt(Math.sin((t / 0.12) * Math.PI / 2));
    else if (t < 0.72) r = R;
    else r = R * (1 - Math.pow((t - 0.72) / 0.28, 1.6) * 0.82);
    prof.push(new THREE.Vector2(Math.max(0.001, r), t * len));
  }
  const fusG = new THREE.LatheGeometry(prof, 24);
  fusG.rotateX(Math.PI / 2); // axis Y -> Z (nose at z=0 -> rotate so that nose is -Z)
  fusG.translate(0, 0, -len / 2);
  // tail upsweep
  const p = fusG.attributes.position;
  for (let i = 0; i < p.count; i++) { const z = p.getZ(i); const t = (z + len / 2) / len; if (t > 0.72) p.setY(i, p.getY(i) + Math.pow((t - 0.72) / 0.28, 2) * R * 0.7); }
  // lathe uv: u = around, v = along; remap to livery (x along length, y around)
  const uv = fusG.attributes.uv;
  for (let i = 0; i < uv.count; i++) { const u = uv.getX(i), v = uv.getY(i); uv.setXY(i, v, u); }
  fusG.computeVertexNormals();
  const tex = liveryTexture(airline);
  const bodyMat = litMaterial({ color: 0xffffff, rough: 0.35, metal: 0.1, map: tex });
  const greyMat = litMaterial({ color: 0xcfd3da, rough: 0.4, metal: 0.3 });
  const [c1] = LIVERIES[airline] || ['#dfe3ea'];
  const tailMat = litMaterial({ color: new THREE.Color(c1).convertSRGBToLinear().getHex(), rough: 0.4 });
  const fus = new THREE.Mesh(fusG, bodyMat); group.add(fus);

  if (heli) {
    const boom = new THREE.Mesh(new THREE.CylinderGeometry(R * 0.18, R * 0.25, len * 0.5, 10).rotateX(Math.PI / 2).translate(0, R * 0.3, len * 0.35), greyMat); group.add(boom);
    const rotor = new THREE.Mesh(new THREE.CylinderGeometry(span / 2, span / 2, 0.05, 32).translate(0, R * 1.4, 0), litMaterial({ color: 0x222222, opacity: 0.25, transparent: true, side: THREE.DoubleSide }));
    rotor.userData.spin = 40; group.add(rotor);
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.1, R * 1.2, R).translate(0, R * 0.6, len * 0.58), tailMat); group.add(fin);
    group.userData.dims = { len, span, R, wingY: 0, wingZ: 0 };
    cache.set(key, group);
    return group.clone();
  }

  // ---------------- wings
  const highWing = kind === 'T' && len > 15 || kind === 'P' && false;
  const sweep = kind === 'J' ? (len > 30 ? 30 : 22) : kind === 'T' ? 3 : 2;
  const rootChord = kind === 'J' ? span * 0.2 : span * 0.11;
  const tipChord = rootChord * (kind === 'J' ? 0.28 : 0.6);
  const wingZ = kind === 'J' ? -len * 0.08 : -len * 0.18;
  const wingY = highWing ? R * 0.85 : -R * 0.45;
  const semi = span / 2 - R * 0.6;
  const wings = merge([
    wingGeom(R * 0.6, semi, rootChord, tipChord, sweep, kind === 'J' ? 5 : 2, 0.12, 1),
    wingGeom(R * 0.6, semi, rootChord, tipChord, sweep, kind === 'J' ? 5 : 2, 0.12, -1),
  ]);
  wings.translate(0, wingY, wingZ);
  group.add(new THREE.Mesh(wings, greyMat));
  // ---------------- tailplane & fin
  const hSpan = span * (kind === 'J' ? 0.34 : 0.36) / 2;
  const tz = len * 0.36;
  const htail = merge([wingGeom(R * 0.3, hSpan, rootChord * 0.5, rootChord * 0.2, sweep + 4, 6, 0.1, 1), wingGeom(R * 0.3, hSpan, rootChord * 0.5, rootChord * 0.2, sweep + 4, 6, 0.1, -1)]);
  htail.translate(0, mount === 'R' ? h * 0.55 : R * 0.45, tz);
  group.add(new THREE.Mesh(htail, greyMat));
  const finH = Math.max(1, h * 0.55 - R * 0.3);
  const fin = wingGeom(0, finH, rootChord * 0.7, rootChord * 0.3, sweep + 10, 0, 0.1, 1);
  fin.rotateZ(Math.PI / 2); fin.translate(0, R * 0.6, len * 0.3);
  group.add(new THREE.Mesh(fin, tailMat));
  // ---------------- engines
  const sw = Math.tan(sweep * Math.PI / 180);
  const engMat = litMaterial({ color: 0xd9dce2, rough: 0.3, metal: 0.5 });
  const inlet = litMaterial({ color: 0x0b0d10, rough: 0.9 });
  const fan = info.fan || 1.5;
  const engines = [];
  const addEngine = (x, y, z, d, l) => {
    const n = new THREE.Mesh(new THREE.CylinderGeometry(d / 2, d * 0.42, l, 20, 1, true).rotateX(Math.PI / 2).translate(x, y, z), engMat);
    const fanDisk = new THREE.Mesh(new THREE.CircleGeometry(d * 0.47, 20).rotateY(Math.PI).translate(x, y, z - l / 2 + 0.05), inlet);
    group.add(n, fanDisk);
    engines.push(new THREE.Vector3(x, y, z + l / 2));
  };
  if (kind === 'J') {
    if (mount === 'R') {
      for (const s of [-1, 1]) addEngine(s * (R + fan * 0.55), R * 0.35, len * 0.22, fan * 1.1, fan * 2.6);
      if (eng === 3) addEngine(0, R * 1.2, len * 0.3, fan, fan * 2.4);
    } else {
      const pos = eng >= 4 ? [0.36, 0.62] : [0.33];
      for (const f of pos) for (const s of [-1, 1]) {
        const x = s * (R * 0.6 + semi * f), zLE = wingZ + semi * f * sw;
        addEngine(x, wingY - fan * 0.55, zLE - fan * 0.9, fan * 1.15, fan * 2.4);
      }
      if (eng === 3) addEngine(0, h * 0.5, len * 0.36, fan, fan * 2.4);
    }
  } else if (kind === 'T' || (kind === 'P' && eng > 1)) {
    const per = Math.max(1, eng / 2);
    for (let i = 0; i < per; i++) for (const s of [-1, 1]) {
      const f = per > 1 ? [0.3, 0.55][i] : 0.32;
      const x = s * (R * 0.6 + semi * f);
      const nac = new THREE.Mesh(new THREE.CylinderGeometry(len * 0.03, len * 0.025, len * 0.28, 12).rotateX(Math.PI / 2).translate(x, wingY, wingZ + len * 0.02), engMat);
      group.add(nac);
      const prop = new THREE.Mesh(new THREE.CircleGeometry(fan / 2, 24).rotateY(Math.PI).translate(x, wingY, wingZ - len * 0.13), litMaterial({ color: 0x111111, opacity: 0.22, transparent: true, side: THREE.DoubleSide }));
      prop.userData.prop = true; group.add(prop);
      engines.push(new THREE.Vector3(x, wingY, wingZ + len * 0.15));
    }
  } else { // single piston / turboprop: nose prop
    const prop = new THREE.Mesh(new THREE.CircleGeometry(fan / 2, 24).rotateY(Math.PI).translate(0, 0, -len / 2 - 0.1), litMaterial({ color: 0x111111, opacity: 0.25, transparent: true, side: THREE.DoubleSide }));
    group.add(prop);
    engines.push(new THREE.Vector3(0, 0, -len / 2 + 1));
  }
  // landing gear (shown on ground / low altitude)
  const gear = new THREE.Group(); gear.name = 'gear';
  const tyre = litMaterial({ color: 0x111111, rough: 0.9 });
  const gearH = Math.max(0.6, R * 0.9);
  const leg = (x, z) => {
    gear.add(new THREE.Mesh(new THREE.CylinderGeometry(0.08 * R, 0.08 * R, gearH, 6).translate(x, -R - gearH / 2 + R * 0.4, z), greyMat));
    gear.add(new THREE.Mesh(new THREE.CylinderGeometry(R * 0.3, R * 0.3, R * 0.25, 12).rotateZ(Math.PI / 2).translate(x, -R - gearH + R * 0.4, z), tyre));
  };
  leg(0, -len * 0.38);
  for (const s of [-1, 1]) leg(s * R * 1.3, wingZ + rootChord * 0.6);
  group.add(gear);
  group.userData.dims = { len, span, R, wingY, wingZ, semi, sweep, rootChord, gearH: gearH + R * 0.6, engines };
  cache.set(key, group);
  return group.clone();
}
