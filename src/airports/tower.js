// Air traffic control tower: real height/position from OSM where mapped, modelled shaft and
// glazed cab with a furnished interior (consoles, chairs, keyboards, screens). The radar
// screens show the live traffic around the airport, the other screen METAR + runway data.
import * as THREE from 'three';
import { litMaterial } from '../render/litMaterial.js';

function screenMaterial(tex) {
  return new THREE.ShaderMaterial({
    uniforms: { uTex: { value: tex }, uI: { value: 1.6 } },
    vertexShader: `#include <common>
#include <logdepthbuf_pars_vertex>
varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.);
#include <logdepthbuf_vertex>
}`,
    fragmentShader: `#include <common>
#include <logdepthbuf_pars_fragment>
uniform sampler2D uTex; uniform float uI; varying vec2 vUv;
void main(){
#include <logdepthbuf_fragment>
 gl_FragColor = vec4(texture2D(uTex, vUv).rgb * uI, 1.0); }`,
    side: THREE.DoubleSide,
  });
}

export function buildTower(height, ap) {
  const g = new THREE.Group();
  const concrete = litMaterial({ color: 0xc9c6bf, rough: 0.8 });
  const dark = litMaterial({ color: 0x2b2f36, rough: 0.5, metal: 0.4 });
  const cabH = 5, cabR = Math.max(6, height * 0.12), shaftR = Math.max(2.6, cabR * 0.45);
  const shaftTop = height - cabH - 1.5;
  // shaft with slight taper
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(shaftR, shaftR * 1.15, shaftTop, 16).rotateX(Math.PI / 2).translate(0, 0, shaftTop / 2), concrete));
  // base building
  g.add(new THREE.Mesh(new THREE.BoxGeometry(cabR * 3, cabR * 2, 8).translate(0, 0, 4), litMaterial({ color: 0xbfc3c8, windows: 1, rough: 0.6 })));
  // sub-cab equipment floor
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(cabR * 0.95, shaftR, 1.5, 8).rotateX(Math.PI / 2).translate(0, 0, shaftTop + 0.75), concrete));
  const floorZ = shaftTop + 1.5;
  // floor
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(cabR, cabR, 0.3, 8).rotateX(Math.PI / 2).translate(0, 0, floorZ), dark));
  // outward-leaning glass panels (8 sides) with mullions
  const glass = litMaterial({ color: 0x5f7d8f, rough: 0.05, metal: 0.2, opacity: 0.22, transparent: true, side: THREE.DoubleSide });
  const mullion = litMaterial({ color: 0x30353c, metal: 0.6, rough: 0.4 });
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
    const w = 2 * cabR * Math.tan(Math.PI / 8) * 1.08;
    const pane = new THREE.Mesh(new THREE.PlaneGeometry(w, cabH), glass);
    pane.position.set(Math.cos(a) * cabR * 1.02, Math.sin(a) * cabR * 1.02, floorZ + cabH / 2);
    pane.rotation.set(Math.PI / 2, 0, a + Math.PI / 2); pane.rotateX(-0.2);
    g.add(pane);
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.18, cabH).translate(0, 0, cabH / 2), mullion);
    const b = a + Math.PI / 8;
    post.position.set(Math.cos(b) * cabR * 1.08, Math.sin(b) * cabR * 1.08, floorZ); post.rotation.set(Math.cos(b) * 0.2 * 0, 0, b);
    g.add(post);
  }
  // roof + antennas
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(cabR * 1.25, cabR * 1.15, 0.8, 8).rotateX(Math.PI / 2).translate(0, 0, floorZ + cabH + 0.4), dark));
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 4, 6).rotateX(Math.PI / 2).translate(1.5, 0, floorZ + cabH + 2.8), mullion));
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 3, 6).rotateX(Math.PI / 2).translate(-1.5, 1, floorZ + cabH + 2.3), mullion));
  // radar dome
  g.add(new THREE.Mesh(new THREE.SphereGeometry(0.9, 16, 8).translate(0, -2, floorZ + cabH + 1.6), litMaterial({ color: 0xffffff })));

  // ---------------- interior: console ring facing outward, chairs, monitors, keyboards
  const consoleMat = litMaterial({ color: 0x3a3f47, rough: 0.6 });
  const chairMat = litMaterial({ color: 0x15171b, rough: 0.8 });
  const keyMat = litMaterial({ color: 0x0c0c0e, rough: 0.6, nightEmissive: 0x050505 });
  const screens = [];
  const radarCanvas = document.createElement('canvas'); radarCanvas.width = radarCanvas.height = 512;
  const infoCanvas = document.createElement('canvas'); infoCanvas.width = 512; infoCanvas.height = 384;
  const radarTex = new THREE.CanvasTexture(radarCanvas); radarTex.colorSpace = THREE.SRGBColorSpace;
  const infoTex = new THREE.CanvasTexture(infoCanvas); infoTex.colorSpace = THREE.SRGBColorSpace;
  const radarMat = screenMaterial(radarTex), infoMat = screenMaterial(infoTex);
  const nConsoles = 6;
  for (let i = 0; i < nConsoles; i++) {
    const a = (i / nConsoles) * Math.PI * 2;
    const r = cabR * 0.72;
    const c = new THREE.Group();
    c.add(new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.9, 0.95).translate(0, 0, 0.47), consoleMat));
    // two screens + keyboard
    for (const [k, mat] of [[-0.62, i % 2 ? infoMat : radarMat], [0.62, i % 2 ? radarMat : infoMat]]) {
      const s = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 0.82), mat);
      s.position.set(k, 0.2, 1.45); s.rotation.set(Math.PI / 2 - 0.25, 0, 0);
      // face outward (towards the windows) — the console group is rotated below
      c.add(s); screens.push(s);
      const bezel = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.06, 0.9).translate(k, 0.25, 1.45), keyMat); bezel.rotation.x = -0.25; c.add(bezel);
    }
    c.add(new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.3, 0.03).translate(0, -0.25, 0.97), keyMat));
    c.add(new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.2, 0.03).translate(0.7, -0.25, 0.97), keyMat));
    // chair
    const chair = new THREE.Group();
    chair.add(new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.45, 6).rotateX(Math.PI / 2).translate(0, 0, 0.22), keyMat));
    chair.add(new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.55, 0.1).translate(0, 0, 0.5), chairMat));
    chair.add(new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.1, 0.6).translate(0, -0.27, 0.85), chairMat));
    chair.position.set(0.3 * (i % 2 ? 1 : -1), -1.15, 0); chair.rotation.z = (i % 3 - 1) * 0.3;
    c.add(chair);
    c.position.set(Math.cos(a) * r, Math.sin(a) * r, floorZ + 0.15);
    c.rotation.z = a - Math.PI / 2;
    // screens face inward to the seated controller (console faces outwards to the windows)
    g.add(c);
  }
  // central supervisor desk
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(1.0, 1.0, 0.9, 12).rotateX(Math.PI / 2).translate(0, 0, floorZ + 0.6), consoleMat));
  // interior lighting (cool LED panels) as night emission on the ceiling
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(cabR * 0.9, cabR * 0.9, 0.05, 8).rotateX(Math.PI / 2).translate(0, 0, floorZ + cabH - 0.1), litMaterial({ color: 0x444444, nightEmissive: 0x9fb4c8, nightIntensity: 0.06, side: THREE.DoubleSide })));
  return {
    group: g, eyeZ: floorZ + 1.75, cabR, radarCanvas, infoCanvas, radarTex, infoTex, screens,
  };
}

// Draw the live radar scope (real traffic) on the tower screens.
export function drawRadar(canvas, ap, aircraft, rangeNm, now) {
  const g = canvas.getContext('2d'), S = canvas.width, c = S / 2;
  g.fillStyle = '#020a06'; g.fillRect(0, 0, S, S);
  g.strokeStyle = 'rgba(60,255,140,0.18)'; g.lineWidth = 1;
  for (let r = 1; r <= 4; r++) { g.beginPath(); g.arc(c, c, (c - 8) * r / 4, 0, 7); g.stroke(); }
  for (let a = 0; a < 360; a += 30) { const t = a * Math.PI / 180; g.beginPath(); g.moveTo(c, c); g.lineTo(c + Math.sin(t) * (c - 8), c - Math.cos(t) * (c - 8)); g.stroke(); }
  // sweep
  const sw = ((now / 1000) % 4) / 4 * Math.PI * 2;
  const grad = g.createConicGradient(sw - Math.PI / 2 - 0.6, c, c);
  grad.addColorStop(0, 'rgba(60,255,140,0)'); grad.addColorStop(0.09, 'rgba(60,255,140,0.18)'); grad.addColorStop(0.1, 'rgba(60,255,140,0)');
  g.fillStyle = grad; g.beginPath(); g.arc(c, c, c - 8, 0, 7); g.fill();
  g.font = 'bold 13px monospace'; g.textBaseline = 'top';
  const k = (c - 8) / (rangeNm * 1852);
  for (const a of aircraft) {
    const s = a.state;
    const dx = (s.lon - ap.lon) * 111320 * Math.cos(ap.lat * Math.PI / 180), dy = (s.lat - ap.lat) * 110540;
    const x = c + dx * k, y = c - dy * k;
    if (x < 0 || y < 0 || x > S || y > S) continue;
    g.fillStyle = s.ground ? '#9fb3a6' : '#5dff9a';
    g.fillRect(x - 3, y - 3, 6, 6);
    const t = s.track * Math.PI / 180;
    g.strokeStyle = g.fillStyle; g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.sin(t) * 16, y - Math.cos(t) * 16); g.stroke();
    g.fillText(a.callsign || a.hex.toUpperCase(), x + 6, y + 4);
    if (!s.ground) g.fillText(`${String(Math.round(s.h / 30.48)).padStart(3, '0')} ${Math.round(s.gs / 0.5144)}`, x + 6, y + 18);
  }
  g.fillStyle = '#5dff9a'; g.font = '12px monospace';
  g.fillText(`${ap.icao}  ${rangeNm} NM  ${new Date(now).toISOString().slice(11, 19)}Z`, 10, 8);
}
export function drawInfo(canvas, ap, metar, runways, papiText) {
  const g = canvas.getContext('2d');
  g.fillStyle = '#05080e'; g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = '#8fc8ff'; g.font = 'bold 22px monospace'; g.fillText(ap.icao + '  ' + (ap.iata || ''), 14, 30);
  g.font = '14px monospace'; g.fillStyle = '#d7e3f4';
  const raw = metar?.raw || 'METAR no disponible';
  const words = raw.split(' '); let line = '', y = 60;
  for (const w of words) { if ((line + w).length > 52) { g.fillText(line, 14, y); y += 18; line = ''; } line += w + ' '; }
  g.fillText(line, 14, y); y += 30;
  g.fillStyle = '#ffd36b';
  for (const r of runways.slice(0, 6)) { g.fillText(`RWY ${r.le.id}/${r.he.id}  ${Math.round(r.len)} m`, 14, y); y += 18; }
  y += 10; g.fillStyle = '#9fffb8';
  for (const t of (papiText || []).slice(0, 5)) { g.fillText(t, 14, y); y += 18; }
}
