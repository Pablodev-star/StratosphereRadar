// Airport system: airport icons, automatic 3D build of nearby airports, PAPI indications driven by
// real approaching traffic, jet bridges docking to parked aircraft, stand snapping, frequency
// activity estimation and movement statistics.
import * as THREE from 'three';
import { AirportDB } from './airportData.js';
import { AirportScene } from './airportScene.js';
import { drawRadar, drawInfo } from './tower.js';
import { IconLayer, projectPoint } from '../render/iconLayer.js';
import { geodeticToEcef, haversine, bearing, toLocalEN, fromLocalEN, DEG, FT, NM } from '../core/geo.js';
import { localLights } from '../render/litMaterial.js';

function airportAtlas() {
  const S = 64, cv = document.createElement('canvas'); cv.width = S * 3; cv.height = S;
  const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.strokeStyle = '#fff';
  // 0: large (ring + runway), 1: medium (ring), 2: small (dot)
  g.lineWidth = 7; g.beginPath(); g.arc(S / 2, S / 2, 22, 0, 7); g.stroke(); g.fillRect(S / 2 - 4, 6, 8, S - 12);
  g.beginPath(); g.arc(S * 1.5, S / 2, 18, 0, 7); g.stroke();
  g.beginPath(); g.arc(S * 2.5, S / 2, 12, 0, 7); g.fill();
  return cv;
}

export class AirportSystem {
  constructor(app) {
    this.app = app;
    this.db = new AirportDB();
    this.icons = new IconLayer(airportAtlas(), 3, 4096);
    this.icons.material.uniforms.uOutline.value = 1;
    this.scenes = new Map(); // icao -> AirportScene
    this.building = new Set();
    this.screen = [];
    this.movements = new Map(); // icao -> [{t, kind, callsign}]
    this.autoBuild = true;
    this.lastCheck = 0;
  }
  init(engine) {
    this.engine = engine;
    this.group = new THREE.Group(); this.group.name = 'airports'; engine.scene.add(this.group);
    this.app.overlay.scene.add(this.icons.mesh);
  }

  surfaceHeight(lat, lon) {
    for (const s of this.scenes.values()) if (s.dem && s.contains(lat, lon)) { const h = s.heightAt(lat, lon); if (h != null) return h; }
    return null;
  }

  async open(a) {
    if (this.scenes.has(a.icao) || this.building.has(a.icao)) return this.scenes.get(a.icao);
    this.building.add(a.icao);
    try {
      const det = await this.db.details(a);
      const s = new AirportScene(this, a, det);
      this.scenes.set(a.icao, s);
      this.group.add(s.group);
      await s.build();
      this.db.metar(a.icao).then(m => { s.metar = m; this.applyMetar(s); });
      return s;
    } finally { this.building.delete(a.icao); }
  }

  applyMetar(s) {
    const w = s.metar?.parsed?.wind;
    for (const ws of s.windsocks) {
      if (!w) continue;
      // windsock points downwind; METAR gives direction the wind blows FROM (true for METAR? magnetic for ATIS; METAR is true)
      const to = ((w.dir ?? 0) + 180) * DEG;
      ws.cone.parent.rotation.z = Math.PI / 2 - to;
      const ext = Math.min(1, (w.spd || 0) / 15);
      ws.cone.rotation.y = (1 - ext) * 1.1;
    }
  }

  update(f, engine) {
    if (!this.db.list.length) return;
    const cam = engine.camera, c = engine.controls;
    const W = this.app.overlay.w, H = this.app.overlay.h;
    // ---------------------------------------------------- icons
    this.icons.begin(); this.screen.length = 0;
    const range = c.mode === 'free' ? 3000 : c.range;
    const maxType = range > 4e6 ? 0 : range > 8e5 ? 1 : 2;
    const center = c.mode === 'free' ? f.camGeo : c.target;
    const cands = range > 4e6 ? this.db.list.filter(a => a.type === 0 && a.sched) : this.db.near(center.lat, center.lon, Math.min(4e6, range * 2.2), maxType);
    let n = 0;
    const grid = new Set(), cell = range > 1.5e6 ? 90 : range > 4e5 ? 46 : range > 1.5e5 ? 34 : 24;
    cands.sort((x, y) => x.type - y.type || (y.sched ? 1 : 0) - (x.sched ? 1 : 0));
    for (const a of cands) {
      if (n > 1500) break;
      if (a.type > maxType) continue;
      a.pos ||= geodeticToEcef(a.lat, a.lon, a.elevFt * FT);
      const p = projectPoint(a.pos, cam, W, H, a._scr || (a._scr = {}));
      if (!p || p.x < -20 || p.y < -20 || p.x > W + 20 || p.y > H + 20) continue;
      if (this.scenes.get(a.icao)?.state === 'complete' && p.d < 6000) continue;
      // declutter by real distance from the camera (perspective views show far-away fields)
      const lim = a.type === 0 ? 1e9 : a.type === 1 ? (range > 7e5 ? 0 : Math.max(120000, range * 1.2)) : (range > 1.2e5 ? 0 : Math.max(25000, range * 0.5));
      if (p.d > lim && a !== this.selected) continue;
      if (a.type === 0 && range > 1.5e6 && !a.sched && a !== this.selected) continue; // global view: scheduled hubs only
      const gk = Math.floor(p.x / cell) + ',' + Math.floor(p.y / cell);
      if (grid.has(gk) && a !== this.selected) continue;
      grid.add(gk);
      n++;
      this.screen.push(a);
      const col = a === this.selected ? [1, 1, 1] : a.type === 0 ? [0.36, 0.82, 1.0] : a.type === 1 ? [0.55, 0.78, 0.95] : [0.7, 0.75, 0.8];
      this.icons.push(p.x, p.y, (a.type === 0 ? 20 : a.type === 1 ? 15 : 10) * (range > 4e6 ? 0.7 : 1), 0, ...col, a.type === 2 ? 0.75 : 0.95, Math.min(2, a.type));
    }
    this.icons.end();

    // ---------------------------------------------------- auto build nearby airports
    if (this.autoBuild && f.time - this.lastCheck > 1.5) {
      this.lastCheck = f.time;
      const alt = f.camGeo.h - (engine.globe.heightAt(f.camGeo.lat, f.camGeo.lon) ?? 0);
      if (alt < 25000) {
        const near = this.db.near(f.camGeo.lat, f.camGeo.lon, 18000, 2).filter(a => a.type <= 1 || alt < 4000).slice(0, 2);
        for (const a of near) this.open(a);
      }
      // drop far scenes
      for (const [icao, s] of this.scenes) {
        const d = haversine(f.camGeo.lat, f.camGeo.lon, s.ap.lat, s.ap.lon);
        if (d > 70000 && s !== this.app.ui?.airportScene) { this.group.remove(s.group); s.dispose(); this.scenes.delete(icao); }
      }
    }

    // ---------------------------------------------------- per-airport live behaviour
    const night = f.sunDir.dot(cam.position.clone().normalize()) < 0.03;
    const lights = [];
    const traffic = this.app.traffic?.store;
    for (const s of this.scenes.values()) {
      if (!s.lights) continue;
      if (s.poolMesh) s.poolMesh.material.uniforms.uNight.value = night ? 1 : 0;
      // nearest floodlights become real light sources for aircraft/pavement
      if (night && s.frame) {
        for (const fl of s.floodlights) {
          const p = new THREE.Vector3(fl[0], fl[1], fl[2]).applyMatrix4(s.frame);
          lights.push([p.distanceToSquared(cam.position), p, fl[3]]);
        }
      }
      if (traffic) this.updateAirportTraffic(s, traffic, f);
    }
    if (night) this.app.city?.collectLights(cam.position, lights);
    // feed the 16 nearest point lights to the lit material (view space)
    lights.sort((a, b) => a[0] - b[0]);
    const L = localLights;
    L.uLightCount.value = Math.min(16, lights.length);
    for (let i = 0; i < L.uLightCount.value; i++) {
      L.uLightPos.value[i].copy(lights[i][1]).applyMatrix4(cam.matrixWorldInverse);
      L.uLightCol.value[i].set(1, 0.85, 0.62).multiplyScalar(lights[i][2] > 0.5 ? 2.5 : 0.22);
    }
  }

  // PAPI driven by real approaching aircraft, jet bridges, frequency activity, movements
  updateAirportTraffic(s, store, f) {
    const ap = s.ap;
    const near = [];
    for (const a of store.values()) {
      const st = a.state; if (!st || st.lat == null) continue;
      if (Math.abs(st.lat - ap.lat) > 0.5 || Math.abs(st.lon - ap.lon) > 0.7) continue;
      near.push(a);
    }
    s.traffic = near;
    // ------------- PAPI: find the aircraft on final for each runway end
    s.papiText = [];
    for (const P of s.papis) {
      let best = null;
      const thr = fromLocalEN(ap.lat, ap.lon, P.T[0] + P.d[0] * P.aim, P.T[1] + P.d[1] * P.aim);
      const thrH = s.heightAt(thr[0], thr[1]) ?? s.h0;
      const crs = (Math.atan2(P.d[0], P.d[1]) / DEG + 360) % 360;
      for (const a of near) {
        const st = a.state; if (st.ground || st.vs > 1) continue;
        const dist = haversine(st.lat, st.lon, thr[0], thr[1]);
        if (dist < 300 || dist > 18000) continue;
        const brg = bearing(st.lat, st.lon, thr[0], thr[1]);
        const off = Math.abs(((brg - crs + 540) % 360) - 180), trkOff = Math.abs(((st.track - crs + 540) % 360) - 180);
        if (off > 8 || trkOff > 25) continue;
        const hgt = st.h - (thrH + 4); // PAPI eye-height datum ≈ 4 m above threshold
        const ang = Math.atan2(hgt, dist) / DEG;
        if (ang < 0 || ang > 8) continue;
        // uncertainty: ADS-B altitude quantisation (25 ft) + QNH correction + extrapolation time
        const age = (Date.now() - a.fix.t) / 1000;
        const sigmaH = Math.hypot(5, 3 + Math.abs(st.vs) * age * 0.15);
        const sigmaA = Math.atan2(sigmaH, dist) / DEG;
        if (!best || dist < best.dist) best = { a, dist, ang, sigmaA };
      }
      const u = P.field.material.uniforms;
      if (best) {
        // observer override: PAPI shows what that pilot sees
        const st = best.a.state;
        const obs = geodeticToEcef(st.lat, st.lon, st.h).applyMatrix4(this.engine.camera.matrixWorldInverse);
        u.uObserver.value.copy(obs); u.uUseObserver.value = 1;
        const lights = P.angles.map(t => best.ang > t ? '⚪' : '🔴').join('');
        P.indication = { a: best.a, callsign: best.a.callsign || best.a.hex, ang: best.ang, sigma: best.sigmaA, lights, dist: best.dist };
        s.papiText.push(`${P.id} ${best.a.callsign || best.a.hex} ${best.ang.toFixed(2)}° ±${best.sigmaA.toFixed(2)} ${P.angles.map(t => best.ang > t ? 'W' : 'R').join('')}`);
      } else { u.uUseObserver.value = 0; P.indication = null; }
    }
    // ------------- stand snapping & jet bridges
    for (const a of near) {
      const st = a.state;
      if (!st.ground) { a.stand = null; continue; }
      const [e, n] = toLocalEN(ap.lat, ap.lon, st.lat, st.lon);
      if (st.gs < 1.5) {
        let best = null;
        for (const sd of s.stands) { const d = Math.hypot(sd.p[0] - e, sd.p[1] - n); if (d < 30 && (!best || d < best.d)) best = { d, sd }; }
        a.stand = best?.sd || null;
      } else a.stand = null;
    }
    for (const j of s.jetways) {
      if (!j.stand) { s.setJetway(j, null, f.dt); continue; }
      const a = near.find(x => x.stand === j.stand && x.state.gs < 0.3);
      if (a) {
        // door L1: left side, ~12% of length behind the nose
        const st = a.state, info = a.info;
        const [e, n] = toLocalEN(ap.lat, ap.lon, st.lat, st.lon);
        const hd = st.track * DEG, fwd = [Math.sin(hd), Math.cos(hd)], left = [-fwd[1], fwd[0]];
        const back = info.len * 0.38, side = info.len * 0.052 + 2.2;
        s.setJetway(j, [e + fwd[0] * back + left[0] * side, n + fwd[1] * back + left[1] * side], f.dt);
      } else s.setJetway(j, null, f.dt);
    }
    // ------------- movements (take-offs / landings) detected from phase transitions
    const mv = this.movements.get(ap.icao) || this.movements.set(ap.icao, []).get(ap.icao);
    for (const a of near) {
      const ph = a.state.phase;
      const prev = a._apPhase?.[ap.icao];
      (a._apPhase ||= {})[ap.icao] = ph;
      if (!prev || prev === ph) continue;
      const d = haversine(a.state.lat, a.state.lon, ap.lat, ap.lon);
      if (d > 6000) continue;
      if ((prev === 'takeoff' || prev === 'runway') && !a.state.ground) mv.push({ t: Date.now(), kind: 'dep', cs: a.callsign || a.hex });
      if (prev === 'approach' && a.state.ground) mv.push({ t: Date.now(), kind: 'arr', cs: a.callsign || a.hex });
    }
    // ------------- tower screens (2 Hz)
    if (s.tower && (!s._scr || f.time - s._scr > 0.5)) {
      s._scr = f.time;
      const cam = this.engine.camera.position;
      const towerPos = new THREE.Vector3(s.tower.p[0], s.tower.p[1], s.tower.z + s.tower.height).applyMatrix4(s.frame);
      if (towerPos.distanceTo(cam) < 3000) {
        drawRadar(s.tower.radarCanvas, ap, near, 25, Date.now()); s.tower.radarTex.needsUpdate = true;
        drawInfo(s.tower.infoCanvas, ap, s.metar, s.runways, s.papiText); s.tower.infoTex.needsUpdate = true;
      }
    }
  }

  // Classify live traffic around an airport by phase and the ATC unit that would work it
  // (estimated from phase/position: ADS-B does not carry the tuned frequency).
  classify(s) {
    const ap = s.ap;
    const res = { parked: [], taxi: [], takeoff: [], landing: [], approach: [], departure: [], overflight: [] };
    for (const a of s.traffic || []) {
      const st = a.state, d = haversine(st.lat, st.lon, ap.lat, ap.lon);
      const agl = st.h - (s.h0 ?? ap.elevFt * FT);
      if (st.ground) {
        if (d > 5000) continue;
        if (st.phase === 'parked') res.parked.push(a);
        else if (st.phase === 'takeoff') res.takeoff.push(a);
        else if (st.phase === 'landing' || st.phase === 'runway') res.landing.push(a);
        else res.taxi.push(a);
      } else if (d < 45 * NM && agl < 4500) {
        if (st.vs < -1 && d < 30 * NM) res.approach.push(a);
        else if (st.vs > 1 && d < 30 * NM) res.departure.push(a);
        else res.overflight.push(a);
      }
    }
    return res;
  }
  freqActivity(s, freqs) {
    const c = this.classify(s);
    const map = { GND: [...c.taxi], TWR: [...c.takeoff, ...c.landing, ...c.approach.filter(a => haversine(a.state.lat, a.state.lon, s.ap.lat, s.ap.lon) < 10 * NM)], APP: c.approach, DEP: c.departure, DEL: c.parked.filter(a => Date.now() - a.lastSeen < 20000), CTAF: [...c.taxi, ...c.takeoff, ...c.landing, ...c.approach], UNIC: [] };
    return freqs.map(([type, desc, mhz]) => {
      const T = (type || '').toUpperCase();
      const key = T.includes('GND') || T.includes('GROUND') ? 'GND' : T.includes('TWR') || T.includes('TOWER') ? 'TWR' : T.includes('APP') || T.includes('ARR') ? 'APP' : T.includes('DEP') ? 'DEP' : T.includes('DEL') || T.includes('CLD') ? 'DEL' : T.includes('CTAF') || T.includes('AFIS') || T.includes('A/G') ? 'CTAF' : 'UNIC';
      return { type, desc, mhz, aircraft: map[key] || [] };
    });
  }

  pick(x, y) {
    const H = this.app.overlay.h;
    let best = null, bd = 16 * 16;
    for (const a of this.screen) { const dx = a._scr.x - x, dy = a._scr.y - (H - y), d = dx * dx + dy * dy; if (d < bd) { bd = d; best = a; } }
    return best;
  }
}
