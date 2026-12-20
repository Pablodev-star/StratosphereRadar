import { h, icon, esc } from './dom.js';
import { apiFetch } from '../core/net.js';
import { clock } from '../core/clock.js';
import { FT, KT, haversine, geodeticToEcef, enuMatrix, DEG, ecefToGeodetic } from '../core/geo.js';
import { sunElevation } from '../core/astro.js';
import { TYPE_NAMES, describeWx, airportPhotos, chartLinks } from '../airports/airportData.js';
import * as THREE from 'three';

const fmt = (v, d = 0) => (v == null || !isFinite(v) ? '—' : Number(v).toLocaleString('es-ES', { maximumFractionDigits: d, minimumFractionDigits: d }));
const PHASE = { parked: 'Estacionado', pushback: 'Retroceso', taxi: 'Rodando', takeoff: 'Despegando', runway: 'En pista', landing: 'Aterrizando', approach: 'Aproximación', departure: 'Salida', climb: 'Ascenso', descent: 'Descenso', cruise: 'Crucero' };

export class UI {
  constructor(app) {
    this.app = app; this.engine = app.engine;
    this.root = document.getElementById('ui');
    this.layers = app.layers;
    this.build();
    this.engine.controls.onTap = (x, y) => this.tap(x, y);
    setInterval(() => this.tick(), 500);
  }

  // ------------------------------------------------------------------ layout
  build() {
    const R = this.root;
    // loader
    this.loader = h('div', { class: 'loader' }, h('div', {}, h('div', { class: 'ring' }), h('p', {}, 'Construyendo la Tierra…')));
    document.body.append(this.loader);
    setTimeout(() => this.loader.classList.add('off'), 2500);
    // top bar
    this.searchInput = h('input', { placeholder: 'Buscar aeropuerto, vuelo, matrícula…', autocomplete: 'off', spellcheck: 'false', onInput: () => this.search(), onKeydown: e => this.searchKey(e), onFocus: () => this.search() });
    this.results = h('div', { class: 'results glass' });
    this.clockEl = h('div', { class: 'clock glass', onClick: () => this.toggle('time') });
    R.append(h('div', { class: 'topbar' },
      h('div', { class: 'brand glass' }, h('div', { class: 'logo' }), h('span', {}, 'Stratosphere'), h('small', {}, 'Radar')),
      h('div', { class: 'search' }, h('div', { class: 'box glass' }, icon('search', 18), this.searchInput), this.results),
      h('div', { class: 'spacer' }),
      this.clockEl));
    document.addEventListener('pointerdown', e => { if (!e.target.closest('.search')) this.results.classList.remove('on'); });
    // toolbar
    const tb = (name, tip, fn, id) => { const b = h('button', { class: 'tb', onClick: fn, 'aria-label': tip }, icon(name, 21), h('span', { class: 'tip' }, tip)); if (id) this['tb_' + id] = b; return b; };
    R.append(h('div', { class: 'toolbar glass' },
      tb('layers', 'Capas', () => this.toggle('layers'), 'layers'),
      tb('cloud', 'Meteorología', () => this.toggle('weather'), 'weather'),
      tb('eye', 'Vistas', () => this.toggle('views'), 'views'),
      h('div', { class: 'sep' }),
      tb('locate', 'Mi ubicación', () => this.locate()),
      tb('globe', 'Vista global', () => { this.engine.controls.flyTo({ lat: this.engine.controls.target.lat, lon: this.engine.controls.target.lon, range: 2.0e7, tilt: 0, heading: 0 }); }),
      tb('cog', 'Ajustes', () => this.toggle('settings'), 'settings')));
    // popovers
    this.pops = {};
    this.pops.layers = this.pop('layers', 'Capas', [
      ['traffic', 'plane', 'Tráfico aéreo en vivo', 'ADS-B en tiempo real'],
      ['models', 'plane', 'Aviones 3D', 'Modelos con luces reales al acercarte'],
      ['jetblast', 'blast', 'Jet blast', 'Chorro de motores según tipo y empuje'],
      ['airports', 'tower', 'Aeropuertos', 'Iconos y aeropuertos 3D desde OSM'],
      ['buildings', 'building', 'Edificios OSM', 'Ciudades 3D reales'],
      ['nightlights', 'sun', 'Luces nocturnas OSM', 'Calles, ventanas y farolas reales'],
      ['cars', 'car', 'Tráfico rodado', 'Coches simulados en calles OSM'],
      ['trees', 'tree', 'Árboles', 'Bosques y parques OSM, según la estación'],
      ['stars', 'sun', 'Cielo real', 'Estrellas Hipparcos y Vía Láctea'],
      ['labels', 'plane', 'Etiquetas', 'Indicativos sobre los aviones'],
    ]);
    this.pops.weather = this.pop('weather', 'Meteorología', [
      ['clouds', 'cloud', 'Nubes volumétricas', 'NOAA GFS + METAR, advectadas por el viento'],
      ['rain', 'rain', 'Lluvia volumétrica', 'Desde las nubes que precipitan'],
      ['lightning', 'bolt', 'Tormentas y rayos', 'Donde hay convección real'],
      ['aurora', 'aurora', 'Auroras', 'NOAA SWPC OVATION en tiempo real'],
      ['precip', 'rain', 'Capa de precipitación', 'Intensidad real del modelo GFS'],
      ['temperature', 'temp', 'Capa de temperatura', 'Temperatura real a 2 m'],
      ['wind', 'wind', 'Corrientes de viento', 'Partículas con viento real'],
    ]);
    this.pops.views = h('div', { class: 'pop glass' });
    this.pops.settings = this.settingsPop();
    this.pops.time = this.timePop();
    for (const p of Object.values(this.pops)) R.append(p);
    // detail panel
    this.panel = h('div', { class: 'panel glass' });
    R.append(this.panel);
    this.sheetDrag();
    // status
    this.statusEl = h('div', { class: 'status glass' });
    R.append(this.statusEl);
    R.append(h('div', { class: 'attrib', html: 'Imágenes: <a href="https://s2maps.eu" target="_blank">Sentinel-2 cloudless by EOX</a> (Copernicus) · Relieve: AWS Terrain Tiles · Mapas: © <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> · ADS-B: adsb.lol, OpenSky · Meteo: Open-Meteo, NOAA' }));
    this.viewbar = h('div', { class: 'viewbar glass' }); R.append(this.viewbar);
    this.toastEl = h('div', { class: 'toast glass' }); R.append(this.toastEl);
  }

  pop(id, title, items) {
    const el = h('div', { class: 'pop glass' }, h('h3', {}, title));
    for (const [key, ic, name, sub] of items) {
      const t = h('div', { class: 'toggle' + (this.layers.get(key) ? ' on' : ''), onClick: () => { const v = !this.layers.get(key); this.layers.set(key, v); t.classList.toggle('on', v); } },
        h('div', { class: 'ic' }, icon(ic, 18)), h('div', { class: 'tx' }, name, h('small', {}, sub)), h('div', { class: 'switch' }));
      el.append(t);
    }
    return el;
  }
  settingsPop() {
    const el = h('div', { class: 'pop glass' }, h('h3', {}, 'Imágenes del globo'));
    const seg = (opts, get, set) => { const s = h('div', { class: 'seg' }); const render = () => { s.innerHTML = ''; for (const [v, n] of opts) s.append(h('button', { class: get() === v ? 'on' : '', onClick: () => { set(v); render(); } }, n)); }; render(); return s; };
    el.append(seg([['s2', 'Sentinel-2'], ['hybrid', 'Híbrido HD'], ['esri', 'Esri']], () => this.engine.globe.imageryMode, v => { this.engine.globe.setImagery(v); localStorage.setItem('sr.imagery', v); }));
    el.append(h('h3', {}, 'Calidad gráfica'));
    el.append(seg([[0, 'Baja'], [1, 'Media'], [2, 'Alta'], [3, 'Ultra']], () => this.app.quality, v => this.app.setQuality(v)));
    el.append(h('h3', {}, 'Exageración del relieve'));
    el.append(seg([[1, '1×'], [1.5, '1,5×'], [2, '2×']], () => this.engine.globe.exaggeration, v => { this.engine.globe.exaggeration = v; for (const t of [...this.engine.globe.tiles.values()]) if (t.z > 1) this.engine.globe.disposeTile(t); }));
    el.append(h('h3', {}, 'Unidades'));
    el.append(seg([['ft', 'ft / kt'], ['m', 'm / km/h']], () => this.app.units, v => { this.app.units = v; localStorage.setItem('sr.units', v); }));
    el.append(h('h3', {}, 'Relay de datos'));
    const relay = h('input', { type: 'url', class: 'textin', placeholder: 'https://tu-relay.workers.dev/relay', value: localStorage.getItem('sr.relay') || '',
      onChange: e => { const v = e.target.value.trim(); if (v) localStorage.setItem('sr.relay', v); else localStorage.removeItem('sr.relay'); this.toast(v ? 'Relay guardado' : 'Relay eliminado'); this.app.traffic.feed.poll(true); } });
    el.append(relay, h('p', { class: 'note' }, 'Algunas fuentes (adsb.lol) no permiten CORS desde el navegador. La versión de escritorio y el servidor local incluyen relay; en GitHub Pages puedes desplegar el Worker de Cloudflare de /relay.'));
    el.append(h('p', { class: 'note' }, 'Sin anuncios, sin cuentas. Todo se renderiza en tu dispositivo con datos abiertos en tiempo real.'));
    return el;
  }
  timePop() {
    const el = h('div', { class: 'pop glass timepop' }, h('h3', {}, 'Tiempo de simulación'));
    const dt = h('input', { type: 'datetime-local', onChange: e => clock.setTime(new Date(e.target.value).getTime()) });
    this.dtInput = dt;
    const rates = h('div', { class: 'btnrow' });
    for (const [r, n] of [[1, '1×'], [60, '60×'], [600, '10 min/s'], [3600, '1 h/s'], [86400, '1 día/s']]) rates.append(h('button', { class: 'btn', onClick: () => clock.setRate(r) }, n));
    el.append(h('div', { class: 'btnrow', style: { marginBottom: '10px' } }, h('button', { class: 'btn primary', onClick: () => { clock.live(); } }, 'En directo')), dt, h('h3', { style: { marginTop: '14px' } }, 'Velocidad'), rates,
      h('p', { class: 'note' }, 'El Sol, la Luna, las estrellas y la rotación/órbita de la Tierra se calculan con efemérides reales. Los aviones y la meteo siempre son en directo.'));
    return el;
  }
  toggle(id) {
    for (const [k, p] of Object.entries(this.pops)) { const on = k === id && !p.classList.contains('on'); p.classList.toggle('on', on); this['tb_' + k]?.classList.toggle('on', on); }
    if (id === 'views') this.renderViews();
  }
  toast(msg, ms = 2600) { this.toastEl.textContent = msg; this.toastEl.classList.add('on'); clearTimeout(this._tt); this._tt = setTimeout(() => this.toastEl.classList.remove('on'), ms); }

  // ------------------------------------------------------------------ search
  search() {
    const q = this.searchInput.value.trim();
    const R = this.results; R.innerHTML = '';
    if (q.length < 2) { R.classList.remove('on'); return; }
    const Q = q.toUpperCase();
    const flights = [...this.app.traffic.store.values()].filter(a => (a.callsign || '').toUpperCase().startsWith(Q) || (a.reg || '').toUpperCase().replace('-', '').startsWith(Q.replace('-', '')) || a.hex.toUpperCase() === Q).slice(0, 5);
    const aps = this.app.airports.db.search(q, 7);
    this.resultItems = [];
    for (const a of flights) {
      const b = h('button', { onClick: () => this.selectAircraft(a, true) }, h('span', { class: 'code' }, a.callsign || a.hex.toUpperCase()), h('span', {}, h('div', {}, `${a.type || ''} ${a.reg || ''}`), h('div', { class: 'sub' }, `${PHASE[a.state.phase] || ''} · ${a.state.ground ? 'en tierra' : 'FL' + Math.round(a.state.h / FT / 100)}`)));
      R.append(b); this.resultItems.push(b);
    }
    for (const a of aps) {
      const b = h('button', { onClick: () => this.selectAirport(a, true) }, h('span', { class: 'code' }, a.icao), h('span', {}, h('div', {}, a.name), h('div', { class: 'sub' }, `${a.iata ? a.iata + ' · ' : ''}${a.city || ''} · ${this.app.airports.db.countries[a.country] || a.country}`)));
      R.append(b); this.resultItems.push(b);
    }
    R.classList.toggle('on', this.resultItems.length > 0);
    this.hi = -1;
  }
  searchKey(e) {
    if (!this.resultItems?.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { this.hi = (this.hi + (e.key === 'ArrowDown' ? 1 : -1) + this.resultItems.length) % this.resultItems.length; this.resultItems.forEach((b, i) => b.classList.toggle('hi', i === this.hi)); e.preventDefault(); }
    if (e.key === 'Enter') { (this.resultItems[Math.max(0, this.hi)])?.click(); this.searchInput.blur(); }
    if (e.key === 'Escape') { this.results.classList.remove('on'); this.searchInput.blur(); }
  }

  // ------------------------------------------------------------------ picking
  tap(x, y) {
    const rect = this.engine.canvas.getBoundingClientRect();
    const px = x - rect.left, py = y - rect.top;
    const a = this.app.traffic.pick(px, py);
    if (a) return this.selectAircraft(a);
    const ap = this.app.airports.pick(px, py);
    if (ap) return this.selectAirport(ap);
    // tower click in 3D: enter tower view
    for (const s of this.app.airports.scenes.values()) {
      if (!s.tower) continue;
      const p = new THREE.Vector3(s.tower.p[0], s.tower.p[1], s.tower.z + s.tower.height - 3).applyMatrix4(s.frame);
      const v = p.clone().project(this.engine.camera);
      const sx = (v.x * 0.5 + 0.5) * rect.width, sy = (-v.y * 0.5 + 0.5) * rect.height;
      if (v.z < 1 && Math.hypot(sx - px, sy - py) < 30) return this.towerView(s);
    }
    if (this.panel.classList.contains('on') && matchMedia('(max-width: 720px)').matches) return;
    this.closePanel();
  }

  closePanel() {
    this.panel.classList.remove('on'); document.body.classList.remove('sheet-open');
    this.app.traffic.select(null); this.app.airports.selected = null;
    this.current = null; this.viewbar.classList.remove('on');
  }

  // ------------------------------------------------------------------ aircraft panel
  selectAircraft(a, fly = false) {
    this.results.classList.remove('on');
    this.app.traffic.select(a); this.app.airports.selected = null;
    this.current = { kind: 'ac', a };
    const c = this.engine.controls;
    if (fly) c.flyTo({ lat: a.state.lat, lon: a.state.lon, range: a.state.ground ? 900 : 9000, tilt: 55, heading: a.state.track }, 2.5);
    this.panel.innerHTML = '';
    const photo = h('img', { class: 'photo', alt: '' });
    const credit = h('div', { class: 'note' });
    apiFetch(`https://api.planespotters.net/pub/photos/hex/${a.hex}`).then(r => r.json()).then(j => {
      const p = j.photos?.[0];
      if (p) { photo.src = p.thumbnail_large.src; credit.innerHTML = `Foto: <a href="${esc(p.link)}" target="_blank">© ${esc(p.photographer)} / Planespotters.net</a>`; }
      else photo.remove();
    }).catch(() => photo.remove());
    this.acBody = h('div');
    const head = h('div', { class: 'head' }, h('div', { class: 'title' },
      h('h2', {}, a.callsign || a.reg || a.hex.toUpperCase()),
      h('div', { class: 'sub' }, [a.owner, a.desc || a.type].filter(Boolean).join(' · ') || 'Aeronave'),
      h('div', { class: 'pills' }, a.type ? h('span', { class: 'chip acc' }, a.type) : null, a.reg ? h('span', { class: 'chip' }, a.reg) : null, h('span', { class: 'chip' }, a.hex.toUpperCase()), a.mlat ? h('span', { class: 'chip warn' }, 'MLAT') : null)),
      h('button', { class: 'close', onClick: () => this.closePanel() }, icon('close', 18)));
    const acts = h('div', { class: 'actions' },
      h('button', { class: 'act', onClick: () => this.follow(a) }, icon('locate', 20), 'Seguir'),
      h('button', { class: 'act', onClick: () => this.cockpit(a) }, icon('plane', 20), 'Cabina'),
      h('button', { class: 'act', onClick: () => this.wing(a) }, icon('cam', 20), 'Ala'),
      h('button', { class: 'act', onClick: () => this.chase(a) }, icon('eye', 20), 'Exterior'));
    this.panel.append(h('div', { class: 'grip' }), head, h('div', { class: 'body' }, photo, credit, acts, this.acBody));
    this.panel.classList.add('on'); document.body.classList.add('sheet-open');
    this.renderAircraft();
  }
  renderAircraft() {
    const a = this.current?.a; if (!a || !this.acBody) return;
    const s = a.state, m = this.app.units === 'm';
    const alt = s.ground ? 'Tierra' : m ? fmt(s.h, 0) + ' m' : fmt(s.h / FT, 0) + ' ft';
    const age = (Date.now() - a.fix.t) / 1000;
    const info = a.info;
    const blast = info.blast[2] ? `${info.blast[0]} m ralentí · ${info.blast[1]} m arranque · ${info.blast[2]} m despegue` : '—';
    const cells = [
      ['Altitud', alt, s.ground ? '' : (a.fix.altBaro != null ? 'baro corregida QNH' : 'GNSS')],
      ['Vel. suelo', m ? fmt(s.gs * 3.6) + ' km/h' : fmt(s.gs / KT) + ' kt', a.tas ? `TAS ${a.tas} · IAS ${a.ias ?? '—'}` : ''],
      ['Vel. vertical', m ? fmt(s.vs, 1) + ' m/s' : fmt(s.vs / FT * 60) + ' fpm', ''],
      ['Rumbo', fmt(s.track) + '°', a.turn ? `giro ${fmt(a.turn, 1)}°/s` : 'recto'],
      ['Fase', PHASE[s.phase] || '—', s.agl != null && !s.ground ? `${fmt(s.agl / FT)} ft AGL` : ''],
      ['Squawk', a.squawk || '—', a.emergency ? 'EMERGENCIA ' + a.emergency : ''],
      ['Mach', a.mach ? fmt(a.mach, 3) : '—', a.oat != null ? `OAT ${a.oat}°C` : ''],
      ['Alt. seleccionada', a.navAlt ? fmt(a.navAlt) + ' ft' : '—', a.navQnh ? `QNH ${fmt(a.navQnh, 1)}` : ''],
      ['Viento en vuelo', a.windDir != null ? `${fmt(a.windDir)}° / ${fmt(a.windSpd)} kt` : '—', ''],
      ['Posición', `${fmt(s.lat, 4)}, ${fmt(s.lon, 4)}`, ''],
    ];
    this.acBody.innerHTML = '';
    this.acBody.append(h('div', { class: 'grid' }, cells.map(([k, v, sub]) => h('div', { class: 'cell' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v, sub ? h('small', {}, ' ' + sub) : null)))));
    this.acBody.append(h('div', { class: 'sec' }, 'Calidad del dato'),
      h('div', { class: 'row' }, h('div', { class: 'm' }, `Fuente: ${a.src || '—'}`, h('small', {}, age < 1.5 ? 'posición recién recibida' : `extrapolando trayectoria desde hace ${fmt(age, 1)} s (velocidad, giro, régimen y aceleración)`)), h('span', { class: 'chip ' + (age < 10 ? 'good' : age < 30 ? 'warn' : 'bad') }, age < 10 ? 'EN VIVO' : 'ESTIMADO')),
      h('div', { class: 'sec' }, 'Jet blast (' + (a.type || 'categoría ' + (a.cat || '?')) + ')'),
      h('div', { class: 'row' }, h('div', { class: 'm' }, blast, h('small', {}, 'Distancia hasta ~35 mph de velocidad del chorro, datos de planificación aeroportuaria del fabricante'))));
  }

  // ------------------------------------------------------------------ airport panel
  async selectAirport(ap, fly = false) {
    this.results.classList.remove('on');
    this.app.traffic.select(null); this.app.airports.selected = ap;
    this.current = { kind: 'ap', ap, tab: 'info' };
    if (fly) this.engine.controls.flyTo({ lat: ap.lat, lon: ap.lon, range: ap.type === 0 ? 6500 : 3500, tilt: 55, heading: 0 });
    const db = this.app.airports.db;
    this.panel.innerHTML = '';
    const details = await db.details(ap);
    this.current.details = details;
    const tabs = [['info', 'Resumen'], ['wx', 'Tiempo'], ['freq', 'Frecuencias'], ['traffic', 'Tráfico'], ['charts', 'Cartas'], ['photos', 'Fotos'], ['rwy', 'Pistas']];
    const tabsEl = h('div', { class: 'tabs' });
    const body = h('div', { class: 'body' });
    this.apBody = body;
    const renderTabs = () => { tabsEl.innerHTML = ''; for (const [k, n] of tabs) tabsEl.append(h('button', { class: this.current.tab === k ? 'on' : '', onClick: () => { this.current.tab = k; renderTabs(); this.renderAirport(true); } }, n)); };
    renderTabs();
    const head = h('div', { class: 'head' }, h('div', { class: 'title' },
      h('h2', {}, ap.icao + (ap.iata ? ' · ' + ap.iata : '')),
      h('div', { class: 'sub' }, ap.name),
      h('div', { class: 'pills' }, h('span', { class: 'chip acc' }, TYPE_NAMES[ap.type]), h('span', { class: 'chip' }, db.countries[ap.country] || ap.country), this.metarChip = h('span', { class: 'chip' }, 'METAR…'))),
      h('button', { class: 'close', onClick: () => this.closePanel() }, icon('close', 18)));
    this.panel.append(h('div', { class: 'grip' }), head, tabsEl, body);
    this.panel.classList.add('on'); document.body.classList.add('sheet-open');
    db.metar(ap.icao).then(m => { this.current.metar = m; const fc = m.parsed?.flightCat; this.metarChip.textContent = fc || 'Sin METAR'; this.metarChip.className = 'chip ' + ({ VFR: 'good', MVFR: 'acc', IFR: 'warn', LIFR: 'bad' }[fc] || ''); this.renderAirport(true); });
    airportPhotos(ap, details).then(p => { this.current.photos = p; if (this.current.tab === 'photos' || this.current.tab === 'info') this.renderAirport(true); });
    this.renderAirport(true);
    this.app.airports.open(ap).then(s => { this.airportScene = s; });
  }

  renderAirport(force = false) {
    const cur = this.current; if (!cur || cur.kind !== 'ap') return;
    if (!force && !['traffic', 'freq'].includes(cur.tab)) return;
    const { ap, details } = cur, B = this.apBody; if (!B) return;
    const scene = this.app.airports.scenes.get(ap.icao);
    B.innerHTML = '';
    const m = cur.metar?.parsed;
    if (cur.tab === 'info') {
      const photo = cur.photos?.find(p => p.kind === 'exterior');
      if (photo) B.append(h('img', { class: 'photo', src: photo.thumb, alt: photo.title }));
      B.append(h('div', { class: 'actions' },
        h('button', { class: 'act', onClick: () => this.engine.controls.flyTo({ lat: ap.lat, lon: ap.lon, range: 4500, tilt: 60 }) }, icon('globe', 20), 'Vista 3D'),
        h('button', { class: 'act', onClick: () => scene?.tower ? this.towerView(scene) : this.toast('Cargando el aeropuerto 3D…') }, icon('tower', 20), 'Torre'),
        h('button', { class: 'act', onClick: () => this.groundView(scene) }, icon('eye', 20), 'Plataforma'),
        h('button', { class: 'act', onClick: () => { this.current.tab = 'wx'; this.selectTab('wx'); } }, icon('cloud', 20), 'METAR')));
      const elev = this.app.units === 'm' ? fmt(ap.elevFt * FT) + ' m' : fmt(ap.elevFt) + ' ft';
      const sunEl = sunElevation(clock.now, ap.lat, ap.lon);
      B.append(h('div', { class: 'grid' },
        this.cell('Ciudad', ap.city || '—'), this.cell('Elevación', elev),
        this.cell('Latitud', fmt(ap.lat, 5) + '°'), this.cell('Longitud', fmt(ap.lon, 5) + '°'),
        this.cell('Pistas', String(details.rwy?.length || 0)), this.cell('Frecuencias', String(details.freq?.length || 0)),
        this.cell('Hora local (solar)', new Date(clock.now + ap.lon / 15 * 3600000).toISOString().slice(11, 16)), this.cell('Elevación solar', fmt(sunEl, 1) + '°'),
        this.cell('Modelo 3D', scene ? ({ complete: 'Completo (OSM)', runways: 'Pistas…', 'runways-only': 'Solo pistas' }[scene.state] || 'Cargando…') : 'Al acercarte')));
      if (ap.extract) B.append(h('p', { class: 'note', style: { fontSize: '13px', color: '#c5cfdf' } }, ap.extract));
      if (m) B.append(h('div', { class: 'sec' }, 'METAR'), this.metarBox(cur.metar.raw));
    } else if (cur.tab === 'wx') {
      if (!cur.metar) { B.append(h('p', { class: 'note' }, 'Cargando METAR…')); return; }
      if (!cur.metar.raw) { B.append(h('p', { class: 'note' }, 'Este aeródromo no emite METAR.')); return; }
      B.append(h('div', { class: 'sec' }, `METAR · ${cur.metar.src}`), this.metarBox(cur.metar.raw));
      if (m) {
        const wind = m.wind ? (m.wind.dir == null ? 'Variable' : fmt(m.wind.dir) + '°') + ` / ${fmt(m.wind.spd)} kt` + (m.wind.gust ? ` G${fmt(m.wind.gust)}` : '') : '—';
        B.append(h('div', { class: 'grid' },
          this.cell('Viento', wind, m.windVar ? `variable ${m.windVar[0]}°–${m.windVar[1]}°` : ''),
          this.cell('Visibilidad', m.cavok ? 'CAVOK' : m.vis != null ? (m.vis >= 10000 ? '≥10 km' : fmt(m.vis) + ' m') : '—'),
          this.cell('Temperatura', m.temp != null ? m.temp + ' °C' : '—', m.dew != null ? `rocío ${m.dew} °C` : ''),
          this.cell('QNH', m.qnh ? fmt(m.qnh) + ' hPa' : '—', m.qnh ? fmt(m.qnh / 33.8639, 2) + ' inHg' : ''),
          this.cell('Categoría', m.flightCat), this.cell('Fenómenos', m.wx.map(describeWx).join(', ') || 'ninguno'),
          h('div', { class: 'cell wide' }, h('div', { class: 'k' }, 'Nubes'), h('div', { class: 'v', style: { fontSize: '14px' } }, m.clouds.length ? m.clouds.map(c => `${({ FEW: 'Pocas', SCT: 'Dispersas', BKN: 'Muy nuboso', OVC: 'Cubierto', VV: 'Vis. vertical' })[c.cover]} a ${fmt(c.base)} ft${c.type ? ' (' + c.type + ')' : ''}`).join(' · ') : (m.cavok ? 'CAVOK' : 'Sin nubes significativas')))));
      }
      if (cur.metar.taf) B.append(h('div', { class: 'sec' }, 'TAF'), this.metarBox(cur.metar.taf));
    } else if (cur.tab === 'freq') {
      const fr = details.freq || [];
      if (!fr.length) { B.append(h('p', { class: 'note' }, 'Sin frecuencias publicadas en la base de datos.')); return; }
      const act = scene ? this.app.airports.freqActivity(scene, fr) : fr.map(([type, desc, mhz]) => ({ type, desc, mhz, aircraft: [] }));
      B.append(h('p', { class: 'note' }, 'Aviones por frecuencia estimados según su fase de vuelo y posición (ADS-B no transmite la frecuencia sintonizada).'));
      B.append(h('div', { class: 'list' }, act.map(f => h('div', { class: 'row' }, h('div', { class: 'm' }, h('b', {}, f.type), ' ', f.desc, h('div', { class: 'pills' }, f.aircraft.slice(0, 12).map(a => h('span', { class: 'pill', onClick: () => this.selectAircraft(a, true) }, a.callsign || a.hex)))), h('div', { class: 'r' }, fmt(f.mhz, 3), h('div', { class: 'note', style: { margin: 0, textAlign: 'right' } }, f.aircraft.length + ' activos'))))));
    } else if (cur.tab === 'traffic') {
      if (!scene) { B.append(h('p', { class: 'note' }, 'Acércate al aeropuerto para analizar su tráfico en 3D.')); return; }
      const c = this.app.airports.classify(scene);
      const groups = [['parked', 'Estacionados'], ['taxi', 'Rodando'], ['takeoff', 'Despegando'], ['landing', 'Aterrizando'], ['approach', 'En aproximación'], ['departure', 'En salida']];
      const total = Object.values(c).reduce((s, l) => s + l.length, 0) || 1;
      B.append(h('div', { class: 'grid' }, groups.map(([k, n]) => h('div', { class: 'cell' }, h('div', { class: 'k' }, n), h('div', { class: 'v' }, String(c[k].length)), h('div', { class: 'bar' }, h('i', { style: { width: (c[k].length / total * 100) + '%' } }))))));
      // PAPI live
      const papis = scene.papis.filter(p => p.indication);
      B.append(h('div', { class: 'sec' }, 'PAPI en directo'));
      if (!papis.length) B.append(h('p', { class: 'note' }, 'Ningún avión en final ahora mismo.'));
      for (const p of papis) {
        const i = p.indication;
        const lights = p.angles.map(t => i.ang > t ? '⚪' : '🔴').join('');
        const state = i.ang > 3.5 ? 'muy alto' : i.ang > 3.17 ? 'ligeramente alto' : i.ang >= 2.83 ? 'en senda' : i.ang >= 2.5 ? 'ligeramente bajo' : 'muy bajo';
        B.append(h('div', { class: 'row click', onClick: () => this.selectAircraft(i.a || [...this.app.traffic.store.values()].find(x => (x.callsign || x.hex) === i.callsign), true) }, h('div', { class: 'm' }, `RWY ${p.id} · ${i.callsign}`, h('small', {}, `${fmt(i.ang, 2)}° ±${fmt(i.sigma, 2)}° · ${state} · ${fmt(i.dist / 1852, 1)} NM`)), h('span', { class: 'papi' }, lights)));
      }
      const mv = this.app.airports.movements.get(ap.icao) || [];
      const deps = mv.filter(x => x.kind === 'dep').length, arrs = mv.filter(x => x.kind === 'arr').length;
      const sinceH = Math.max(0.05, (Date.now() - (this.app.startTime || Date.now())) / 3600000);
      B.append(h('div', { class: 'sec' }, 'Operaciones'), h('div', { class: 'grid' }, this.cell('Despegues detectados', String(deps)), this.cell('Aterrizajes detectados', String(arrs)), this.cell('Ritmo actual', fmt((deps + arrs) / sinceH, 0) + ' /h'), this.cell('Estimación diaria', mv.length > 3 ? '≈ ' + fmt((deps + arrs) / sinceH * 17, 0) : '—', 'ritmo × 17 h operativas')));
      for (const [k, n] of groups) if (c[k].length) B.append(h('div', { class: 'sec' }, n), h('div', { class: 'list' }, c[k].slice(0, 30).map(a => h('div', { class: 'row click', onClick: () => this.selectAircraft(a, true) }, h('div', { class: 'm' }, h('b', {}, a.callsign || a.hex), h('small', {}, `${a.type || ''} ${a.reg || ''}${a.stand ? ' · puesto ' + (a.stand.ref || '?') : ''}`)), h('div', { class: 'r' }, a.state.ground ? fmt(a.state.gs / KT) + ' kt' : fmt(a.state.h / FT) + ' ft')))));
    } else if (cur.tab === 'charts') {
      B.append(h('p', { class: 'note' }, 'Cartas aeronáuticas oficiales de la autoridad (AIP) y recopilaciones abiertas para ' + ap.icao + '.'));
      B.append(h('div', { class: 'list' }, chartLinks(ap, details).map(l => h('a', { class: 'row click', href: l.url, target: '_blank', rel: 'noopener' }, icon('chart', 18), h('div', { class: 'm' }, l.name, h('small', {}, l.url)), icon('ext', 16)))));
      if (scene?.runways?.length) {
        B.append(h('div', { class: 'sec' }, 'Plano del aeródromo (generado con datos OSM)'));
        B.append(this.diagram(scene));
      }
    } else if (cur.tab === 'photos') {
      const ph = cur.photos;
      if (!ph) { B.append(h('p', { class: 'note' }, 'Buscando fotos en Wikimedia Commons…')); return; }
      if (!ph.length) { B.append(h('p', { class: 'note' }, 'No hay fotos libres disponibles.')); return; }
      for (const kind of ['exterior', 'interior']) {
        const list = ph.filter(p => p.kind === kind); if (!list.length) continue;
        B.append(h('div', { class: 'sec' }, kind === 'exterior' ? 'Exterior' : 'Interior'), h('div', { class: 'photos' }, list.slice(0, 16).map(p => h('a', { href: p.page || p.full, target: '_blank', rel: 'noopener', title: p.title + ' — ' + p.credit }, h('img', { src: p.thumb, loading: 'lazy', alt: p.title }), h('span', {}, p.credit.split('·')[1] || 'Commons')))));
      }
      B.append(h('p', { class: 'note' }, 'Fotos de Wikimedia Commons / Wikipedia con su licencia libre (pulsa para ver autor y licencia).'));
    } else if (cur.tab === 'rwy') {
      const rw = details.rwy || [];
      B.append(h('table', { class: 't' }, h('tr', {}, h('th', {}, 'Pista'), h('th', {}, 'Long.'), h('th', {}, 'Ancho'), h('th', {}, 'Sup.'), h('th', {}, 'Luces')),
        rw.map(r => h('tr', {}, h('td', {}, `${r.le.id}/${r.he.id}`), h('td', {}, this.app.units === 'm' ? fmt(r.len * FT) + ' m' : fmt(r.len) + ' ft'), h('td', {}, this.app.units === 'm' ? fmt(r.wid * FT) + ' m' : fmt(r.wid) + ' ft'), h('td', {}, r.sfc || '—'), h('td', {}, r.lit ? 'Sí' : 'No')))));
      for (const r of rw) for (const e of [r.le, r.he]) if (e.hdg != null) B.append(h('div', { class: 'row', style: { marginTop: '6px' } }, h('div', { class: 'm' }, `Cabecera ${e.id}`, h('small', {}, `Rumbo verdadero ${fmt(e.hdg, 1)}° · elevación ${e.elev ?? '—'} ft${e.dth ? ' · umbral desplazado ' + e.dth + ' ft' : ''}`))));
    }
  }
  selectTab(t) { this.current.tab = t; this.selectAirport(this.current.ap); this.current.tab = t; }
  cell(k, v, sub) { return h('div', { class: 'cell' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v, sub ? h('small', {}, ' ' + sub) : null)); }
  metarBox(txt) {
    const cp = h('button', { class: 'cp', title: 'Copiar', onClick: () => { navigator.clipboard?.writeText(txt); this.toast('Copiado al portapapeles'); } }, icon('copy', 15));
    return h('div', { class: 'metar' }, txt, cp);
  }
  diagram(s) {
    const cv = h('canvas', { width: 720, height: 720, style: { width: '100%', borderRadius: '12px', background: '#0b111b' } });
    const g = cv.getContext('2d');
    let minE = Infinity, maxE = -Infinity, minN = Infinity, maxN = -Infinity;
    for (const r of s.runways) for (const p of [r.A, r.B]) { minE = Math.min(minE, p[0]); maxE = Math.max(maxE, p[0]); minN = Math.min(minN, p[1]); maxN = Math.max(maxN, p[1]); }
    const pad = 400, k = 700 / Math.max(maxE - minE + pad * 2, maxN - minN + pad * 2);
    const X = e => 10 + (e - minE + pad) * k, Y = n => 710 - (n - minN + pad) * k;
    g.lineCap = 'round';
    for (const a of s.aprons || []) { g.fillStyle = '#25303f'; g.beginPath(); a.forEach((p, i) => i ? g.lineTo(X(p[0]), Y(p[1])) : g.moveTo(X(p[0]), Y(p[1]))); g.fill(); }
    g.strokeStyle = '#a58a2a'; for (const t of s.taxiways) { g.lineWidth = Math.max(1, (t.width || 8) * k); g.beginPath(); t.pts.forEach((p, i) => i ? g.lineTo(X(p[0]), Y(p[1])) : g.moveTo(X(p[0]), Y(p[1]))); g.stroke(); }
    for (const r of s.runways) { g.strokeStyle = '#e8edf5'; g.lineWidth = Math.max(3, r.W * k); g.beginPath(); g.moveTo(X(r.A[0]), Y(r.A[1])); g.lineTo(X(r.B[0]), Y(r.B[1])); g.stroke(); g.fillStyle = '#4fd1ff'; g.font = 'bold 16px system-ui'; g.fillText(r.le.id, X(r.A[0]) + 6, Y(r.A[1]) + 6); g.fillText(r.he.id, X(r.B[0]) + 6, Y(r.B[1]) + 6); }
    g.fillStyle = '#7f8ea6'; for (const t of s.terminals) { g.beginPath(); t.ring.forEach((p, i) => i ? g.lineTo(X(p[0]), Y(p[1])) : g.moveTo(X(p[0]), Y(p[1]))); g.fill(); }
    if (s.tower) { g.fillStyle = '#ffb547'; g.beginPath(); g.arc(X(s.tower.p[0]), Y(s.tower.p[1]), 6, 0, 7); g.fill(); }
    g.fillStyle = '#8b97ad'; g.font = '12px system-ui'; g.fillText('N ↑ · ' + s.ap.icao + ' · datos © OpenStreetMap / OurAirports — no apto para navegación', 14, 22);
    return cv;
  }

  // ------------------------------------------------------------------ views
  renderViews() {
    const P = this.pops.views; P.innerHTML = '';
    P.append(h('h3', {}, 'Vistas'));
    const a = this.app.traffic.selected;
    const items = [
      ['Órbita libre', () => { this.engine.controls.exitSpecial(); }],
      ...(a ? [['Seguir ' + (a.callsign || a.hex), () => this.follow(a)], ['Cabina', () => this.cockpit(a)], ['Ala', () => this.wing(a)], ['Exterior', () => this.chase(a)]] : []),
    ];
    for (const s of this.app.airports.scenes.values()) {
      if (s.tower) items.push([`Torre ${s.ap.icao}`, () => this.towerView(s)]);
      items.push([`Plataforma ${s.ap.icao}`, () => this.groundView(s)]);
    }
    for (const [n, fn] of items) P.append(h('div', { class: 'toggle', onClick: () => { fn(); this.toggle(null); } }, h('div', { class: 'ic' }, icon('eye', 18)), h('div', { class: 'tx' }, n)));
    if (!a) P.append(h('p', { class: 'note' }, 'Selecciona un avión para las vistas de cabina, ala y exterior. Toca una torre de control 3D para entrar en ella.'));
  }
  setViewbar(items) {
    this.viewbar.innerHTML = '';
    for (const [n, fn, on] of items) this.viewbar.append(h('button', { class: on ? 'on' : '', onClick: fn }, n));
    this.viewbar.append(h('button', { onClick: () => { this.engine.controls.exitSpecial(); this.viewbar.classList.remove('on'); } }, icon('close', 16), 'Salir'));
    this.viewbar.classList.add('on');
  }
  follow(a) {
    this.engine.controls.setFollow(this.aircraftAnchor(a, 3), { range: Math.max(80, a.info.len * 4), tilt: 70 });
    this.setViewbar([['Seguir', () => this.follow(a), true], ['Cabina', () => this.cockpit(a)], ['Ala', () => this.wing(a)]]);
  }
  // camera anchor = the drawn model (includes stand/taxiway snapping and gear height), else the state
  aircraftAnchor(a, groundLift = 0) {
    const g = { lat: 0, lon: 0, h: 0 };
    return () => {
      const m = this.app.traffic.models.get(a.hex);
      if (m && m.visible !== false) { ecefToGeodetic(m.position, g); g.h += (m.userData.dims?.R || 2) * 0.5; return g; }
      return a.state && { lat: a.state.lat, lon: a.state.lon, h: a.state.h + (a.state.ground ? groundLift : 0) };
    };
  }
  chase(a) { this.engine.controls.setFollow(this.aircraftAnchor(a), { range: a.info.len * 2.2, tilt: 78 }); this.engine.controls.heading = a.state.track; this.setViewbar([['Exterior', () => this.chase(a), true], ['Cabina', () => this.cockpit(a)], ['Ala', () => this.wing(a)]]); }
  attached(a, local, yaw, pitch, kind) {
    const tr = this.app.traffic;
    this.engine.controls.setFree({
      yaw, pitch, fov: kind === 'cockpit' ? 62 : 55, kind,
      getPose: () => {
        const m = tr.models.get(a.hex);
        if (m) {
          const p = new THREE.Vector3(...local).applyMatrix4(m.matrixWorld);
          const q = new THREE.Quaternion(); m.getWorldQuaternion(q);
          const g = ecefToGeodetic(p);
          return { pos: p, quat: q, lat: g.lat, lon: g.lon };
        }
        const p = geodeticToEcef(a.state.lat, a.state.lon, a.state.h + 3);
        return { pos: p, lat: a.state.lat, lon: a.state.lon };
      },
    });
  }
  cockpit(a) {
    const d = this.app.traffic.models.get(a.hex)?.userData.dims || { len: a.info.len, R: 2 };
    this.attached(a, [-(d.R || 2) * 0.35, (d.R || 2) * 0.35, -d.len / 2 + (d.R || 2) * 1.2], 0, -6, 'cockpit');
    this.setViewbar([['Cabina', () => this.cockpit(a), true], ['Ala', () => this.wing(a)], ['Exterior', () => this.chase(a)]]);
    this.toast('Vista de cabina — arrastra para mirar alrededor');
  }
  wing(a) {
    const d = this.app.traffic.models.get(a.hex)?.userData.dims || { len: a.info.len, R: 2 };
    this.attached(a, [-(d.R || 2) * 1.05, (d.R || 2) * 0.5, -(d.len * 0.05)], -110, -12, 'wing');
    this.setViewbar([['Ala', () => this.wing(a), true], ['Cabina', () => this.cockpit(a)], ['Exterior', () => this.chase(a)]]);
  }
  towerView(s) {
    const t = s.tower; if (!t) return;
    const pos = new THREE.Vector3(t.p[0], t.p[1], t.z + t.eyeZ).applyMatrix4(s.frame);
    const g = ecefToGeodetic(pos);
    const r = s.runways[0];
    let yaw = 0;
    if (r) { const mid = [(r.A[0] + r.B[0]) / 2, (r.A[1] + r.B[1]) / 2]; yaw = Math.atan2(mid[0] - t.p[0], mid[1] - t.p[1]) / DEG; }
    this.engine.controls.setFree({ yaw, pitch: -4, fov: 60, kind: 'tower', getPose: () => ({ pos, lat: g.lat, lon: g.lon }) });
    this.setViewbar([[`Torre ${s.ap.icao}${t.estimated ? ' (pos. estimada)' : ''}`, () => this.towerView(s), true]]);
    this.toast('Vista desde la torre de control — los radares muestran el tráfico real');
  }
  groundView(s) {
    if (!s) { this.toast('Acércate al aeropuerto primero'); return; }
    let p = s.stands[0]?.p || (s.terminals[0]?.ring[0]) || [0, 0];
    if (s.terminals[0]) { const r = s.terminals[0].ring; p = r.reduce((a, q) => [a[0] + q[0] / r.length, a[1] + q[1] / r.length], [0, 0]); p = [p[0], p[1]]; }
    const top = s.terminals[0]?.top ?? s.z(p[0], p[1]) + 12;
    const pos = new THREE.Vector3(p[0], p[1], top + 2.5).applyMatrix4(s.frame);
    const g = ecefToGeodetic(pos);
    const r = s.runways[0];
    let yaw = 0; if (r) { const mid = [(r.A[0] + r.B[0]) / 2, (r.A[1] + r.B[1]) / 2]; yaw = Math.atan2(mid[0] - p[0], mid[1] - p[1]) / DEG; }
    this.engine.controls.setFree({ yaw, pitch: -6, fov: 60, kind: 'ground', getPose: () => ({ pos, lat: g.lat, lon: g.lon }) });
    this.setViewbar([[`Terminal ${s.ap.icao}`, () => this.groundView(s), true]]);
  }

  // ------------------------------------------------------------------ misc
  locate() {
    if (!navigator.geolocation) return this.toast('Geolocalización no disponible');
    navigator.geolocation.getCurrentPosition(p => this.engine.controls.flyTo({ lat: p.coords.latitude, lon: p.coords.longitude, range: 60000, tilt: 45 }), () => this.toast('No se pudo obtener tu ubicación'));
  }
  sheetDrag() {
    let y0 = null, cur = 0;
    this.panel.addEventListener('pointerdown', e => { if (!matchMedia('(max-width: 720px)').matches) return; if (!e.target.closest('.grip,.head')) return; y0 = e.clientY; this.panel.style.transition = 'none'; });
    window.addEventListener('pointermove', e => { if (y0 == null) return; cur = Math.max(-window.innerHeight * 0.3, e.clientY - y0); this.panel.style.setProperty('--sheet', cur + 'px'); });
    window.addEventListener('pointerup', () => { if (y0 == null) return; y0 = null; this.panel.style.transition = ''; if (cur > 140) this.closePanel(); this.panel.style.setProperty('--sheet', (cur < -80 ? -window.innerHeight * 0.3 : 0) + 'px'); cur = 0; });
  }
  renderLegend(lg) {
    if (!this.legendEl) { this.legendEl = h('div', { class: 'legend glass' }); this.root.append(this.legendEl); }
    if (lg === this._legend) return;
    this._legend = lg;
    this.legendEl.style.display = lg ? '' : 'none';
    if (!lg) return;
    const grad = lg.stops.map(([, c], i) => `${c} ${(i / (lg.stops.length - 1) * 100).toFixed(0)}%`).join(',');
    this.legendEl.innerHTML = '';
    this.legendEl.append(h('div', { class: 'lt' }, lg.title), h('div', { class: 'lb', style: { background: `linear-gradient(90deg,${grad})` } }),
      h('div', { class: 'll' }, ...lg.stops.map(([v]) => h('span', {}, String(v)))));
  }
  tick() {
    const now = clock.now, d = new Date(now);
    const live = clock.isLive;
    this.clockEl.innerHTML = '';
    this.clockEl.append(h('span', { class: 'live' + (live ? '' : ' off') }, h('i'), live ? 'Directo' : clock.rate !== 1 ? clock.rate + '×' : 'Simulado'),
      h('span', { class: 't' }, d.toISOString().slice(11, 19) + 'Z'),
      h('span', { class: 'l' }, d.toLocaleString('es-ES', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })));
    if (this.dtInput && document.activeElement !== this.dtInput) { const z = new Date(now - d.getTimezoneOffset() * 60000); this.dtInput.value = z.toISOString().slice(0, 16); }
    const tr = this.app.traffic, st = tr.feed.status;
    if (st.noRelay && st.error && !st.last && !this._relayHint) { this._relayHint = true; this.toast('Sin datos de aviones: esta web necesita un relay de datos (Ajustes → Relay). ' + st.error, 9000); }
    const age = st.last ? (Date.now() - st.last) / 1000 : null;
    this.statusEl.innerHTML = '';
    this.statusEl.append(h('span', { class: 'dot' + (age != null && age < 20 ? '' : ' warn') }),
      h('span', {}, h('b', {}, fmt(tr.store.size)), ' aviones'),
      h('span', { title: st.noRelay ? 'Sin relay de datos: solo OpenSky (créditos diarios limitados). Configura un relay en Ajustes para datos cada pocos segundos.' : st.error || '' },
        st.source !== '—' ? `${st.source === 'opensky-network.org' && st.noRelay ? 'OpenSky (sin relay)' : st.source} · hace ${fmt(age, 0)} s` : (st.error ? 'sin datos ADS-B' + (st.noRelay ? ' · configura un relay' : '') : 'conectando…')),
      h('span', {}, fmt(this.engine.fps, 0) + ' fps'));
    const wx = this.app.weather;
    if (wx?.kp != null && this.layers.get('aurora')) this.statusEl.append(h('span', { title: 'Índice geomagnético planetario (NOAA SWPC)' }, 'Kp ' + wx.kp.toFixed(1)));
    if (wx?.data?.cycle) this.statusEl.append(h('span', { title: 'Ciclo del modelo NOAA GFS' }, 'GFS ' + new Date(wx.data.cycle).toISOString().slice(11, 13) + 'Z'));
    this.renderLegend(wx?.legend);
    if (this.current?.kind === 'ac') this.renderAircraft();
    if (this.current?.kind === 'ap' && (this._apTick = (this._apTick || 0) + 1) % 4 === 0) this.renderAirport();
  }
}
