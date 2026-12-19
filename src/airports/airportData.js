import { apiFetch } from '../core/net.js';
// Airport database (OurAirports, public domain) + live METAR/TAF + photos + chart sources.
import { haversine } from '../core/geo.js';

const base = () => document.baseURI;
export const TYPE_NAMES = ['Gran aeropuerto', 'Aeropuerto mediano', 'Aeródromo pequeño', 'Base de hidroaviones'];

export class AirportDB {
  constructor() {
    this.list = []; this.byIdent = new Map(); this.byIata = new Map(); this.shards = new Map();
    this.metars = new Map(); this.countries = {};
    this.ready = this.load();
  }
  async load() {
    const [rows, countries] = await Promise.all([
      fetch(new URL('data/airports.json', base())).then(r => r.json()),
      fetch(new URL('data/countries.json', base())).then(r => r.json()).catch(() => ({})),
    ]);
    this.countries = countries;
    this.list = rows.map(r => ({ ident: r[0], icao: r[1] || r[0], iata: r[2], name: r[3], lat: r[4], lon: r[5], elevFt: r[6], type: r[7], country: r[8], city: r[9], sched: r[10] }));
    for (const a of this.list) { this.byIdent.set(a.ident, a); if (a.icao) this.byIdent.set(a.icao, a); if (a.iata) this.byIata.set(a.iata, a); }
    // spatial grid (1°) for fast nearest queries
    this.grid = new Map();
    for (const a of this.list) { const k = `${Math.floor(a.lat)}|${Math.floor(a.lon)}`; (this.grid.get(k) || this.grid.set(k, []).get(k)).push(a); }
    return this;
  }
  get(code) { code = (code || '').toUpperCase(); return this.byIdent.get(code) || this.byIata.get(code); }
  search(q, limit = 8) {
    q = q.trim().toUpperCase(); if (q.length < 2) return [];
    const out = [];
    const exact = this.get(q); if (exact) out.push(exact);
    for (const a of this.list) {
      if (out.length >= limit) break;
      if (a === exact) continue;
      if (a.icao.startsWith(q) || a.iata === q || a.name.toUpperCase().includes(q) || (a.city || '').toUpperCase().includes(q)) out.push(a);
    }
    return out;
  }
  near(lat, lon, radiusM, maxType = 2) {
    const out = [];
    const dl = Math.ceil(radiusM / 111000) + 1;
    for (let i = -dl; i <= dl; i++) for (let j = -dl; j <= dl; j++) {
      const cell = this.grid.get(`${Math.floor(lat) + i}|${Math.floor(lon) + j}`); if (!cell) continue;
      for (const a of cell) if (a.type <= maxType) { const d = haversine(lat, lon, a.lat, a.lon); if (d < radiusM) out.push([d, a]); }
    }
    return out.sort((a, b) => a[0] - b[0]).map(x => x[1]);
  }
  async details(a) {
    const shard = a.ident.slice(0, 2).toUpperCase().replace(/[^A-Z0-9]/g, '_');
    if (!this.shards.has(shard)) this.shards.set(shard, fetch(new URL(`data/ap/${shard}.json`, base())).then(r => r.json()).catch(() => ({})));
    const s = await this.shards.get(shard);
    return s[a.ident] || { rwy: [], freq: [] };
  }

  // ---------------------------------------------------------------- METAR / TAF (real observations)
  async metar(icao, force = false) {
    const c = this.metars.get(icao);
    if (c && !force && Date.now() - c.fetched < 5 * 60000) return c;
    let raw = null, taf = null, src = '';
    try {
      const r = await apiFetch(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json&taf=true`);
      if (r.ok) { const j = await r.json(); if (j[0]) { raw = j[0].rawOb; taf = j[0].rawTaf || null; src = 'NOAA AWC'; } }
    } catch { /* try mirror */ }
    if (!raw) {
      try { const r = await apiFetch(`https://metar.vatsim.net/${icao}`); if (r.ok) { const t = (await r.text()).trim(); if (t && t.startsWith(icao)) { raw = t; src = 'NOAA (vía VATSIM)'; } } } catch { }
    }
    const out = { raw, taf, src, fetched: Date.now(), parsed: raw ? parseMetar(raw) : null };
    this.metars.set(icao, out);
    return out;
  }
}

// METAR decoder (ICAO Annex 3 format)
export function parseMetar(raw) {
  const t = raw.replace(/=$/, '').split(/\s+/);
  const m = { raw, clouds: [], wx: [], cavok: false };
  for (let i = 0; i < t.length; i++) {
    const s = t[i];
    let r;
    if ((r = s.match(/^(\d{2})(\d{2})(\d{2})Z$/))) m.time = { d: +r[1], h: +r[2], m: +r[3] };
    else if ((r = s.match(/^(\d{3}|VRB)(\d{2,3})(G(\d{2,3}))?(KT|MPS)$/))) {
      const k = r[5] === 'MPS' ? 1.94384 : 1;
      m.wind = { dir: r[1] === 'VRB' ? null : +r[1], spd: +r[2] * k, gust: r[4] ? +r[4] * k : null };
    } else if ((r = s.match(/^(\d{3})V(\d{3})$/))) m.windVar = [+r[1], +r[2]];
    else if (s === 'CAVOK') { m.cavok = true; m.vis = 10000; }
    else if ((r = s.match(/^(\d{4})(NDV)?$/)) && m.vis == null && m.wind) m.vis = +r[1] === 9999 ? 10000 : +r[1];
    else if ((r = s.match(/^(\d+)SM$/))) m.vis = +r[1] * 1609;
    else if ((r = s.match(/^M?(\d)\/(\d)SM$/))) m.vis = (+r[1] / +r[2]) * 1609;
    else if ((r = s.match(/^(FEW|SCT|BKN|OVC|VV)(\d{3}|\/\/\/)(CB|TCU)?$/))) m.clouds.push({ cover: r[1], base: r[2] === '///' ? null : +r[2] * 100, type: r[3] || '' });
    else if (/^(NSC|NCD|SKC|CLR)$/.test(s)) m.clouds = [];
    else if ((r = s.match(/^(M?\d{2})\/(M?\d{2})?$/))) { m.temp = +r[1].replace('M', '-'); m.dew = r[2] ? +r[2].replace('M', '-') : null; }
    else if ((r = s.match(/^Q(\d{4})$/))) m.qnh = +r[1];
    else if ((r = s.match(/^A(\d{4})$/))) m.qnh = +r[1] / 100 * 33.8639;
    else if ((r = s.match(/^R(\d{2}[LCR]?)\/([PM]?\d{4})/))) (m.rvr ||= []).push({ rwy: r[1], m: +r[2].replace(/[PM]/, '') });
    else if (/^(\+|-|VC)?(MI|BC|PR|DR|BL|SH|TS|FZ)?(DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PO|SQ|FC|SS|DS)+$/.test(s) || /^(\+|-)?TS$/.test(s)) m.wx.push(s);
    else if (s === 'RMK') break;
  }
  m.flightCat = flightCategory(m);
  return m;
}
function flightCategory(m) {
  const ceil = m.clouds.filter(c => c.cover === 'BKN' || c.cover === 'OVC' || c.cover === 'VV').map(c => c.base ?? 0);
  const c = ceil.length ? Math.min(...ceil) : 99999, v = m.vis ?? 10000;
  if (c < 500 || v < 1600) return 'LIFR';
  if (c < 1000 || v < 4800) return 'IFR';
  if (c <= 3000 || v <= 8000) return 'MVFR';
  return 'VFR';
}
const WX = { RA: 'lluvia', DZ: 'llovizna', SN: 'nieve', TS: 'tormenta', FG: 'niebla', BR: 'neblina', HZ: 'calima', SH: 'chubascos', GR: 'granizo', GS: 'granizo menudo', FZ: 'engelante', DU: 'polvo', SA: 'arena', FU: 'humo', VC: 'en las proximidades', SQ: 'turbonada', PL: 'hielo granulado', MI: 'baja', BC: 'bancos', BL: 'ventisca' };
export function describeWx(code) {
  let s = code, out = [];
  if (s[0] === '-') { out.push('ligera'); s = s.slice(1); } else if (s[0] === '+') { out.push('fuerte'); s = s.slice(1); }
  for (let i = 0; i < s.length; i += 2) out.push(WX[s.slice(i, i + 2)] || s.slice(i, i + 2));
  return out.reverse().join(' ');
}

// ---------------------------------------------------------------- photos (Wikimedia Commons)
export async function airportPhotos(a, details) {
  const out = [];
  const seen = new Set();
  const push = (p) => { if (p.thumb && !seen.has(p.thumb)) { seen.add(p.thumb); out.push(p); } };
  const interiorRe = /(interior|inside|hall|terminal \d? ?(inside|interior)|check-?in|lounge|gate area|concourse|departure hall|arrival hall|baggage|sala|vest[ií]bulo|facturaci[oó]n)/i;
  try {
    if (details?.wiki) {
      const title = decodeURIComponent(details.wiki.split('/wiki/')[1] || '');
      const lang = (details.wiki.match(/\/\/(\w+)\.wikipedia/) || [])[1] || 'en';
      const r = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`);
      if (r.ok) { const j = await r.json(); if (j.originalimage || j.thumbnail) push({ thumb: (j.thumbnail || j.originalimage).source, full: (j.originalimage || j.thumbnail).source, title: j.title, credit: 'Wikipedia', kind: 'exterior', page: j.content_urls?.desktop?.page }); a.extract = j.extract; }
    }
  } catch { }
  const commons = async params => {
    const u = `https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=640&${params}`;
    const r = await fetch(u); if (!r.ok) return;
    const j = await r.json();
    for (const p of Object.values(j.query?.pages || {})) {
      const ii = p.imageinfo?.[0]; if (!ii || !/\.(jpe?g|png|webp)$/i.test(ii.url)) continue;
      const t = p.title.replace(/^File:/, '').replace(/\.[a-z]+$/i, '');
      const desc = (ii.extmetadata?.ImageDescription?.value || '').replace(/<[^>]+>/g, '');
      push({ thumb: ii.thumburl, full: ii.url, title: t, credit: (ii.extmetadata?.Artist?.value || '').replace(/<[^>]+>/g, '').slice(0, 60) + ' · ' + (ii.extmetadata?.LicenseShortName?.value || ''), kind: interiorRe.test(t + ' ' + desc) ? 'interior' : 'exterior', page: ii.descriptionurl });
    }
  };
  try {
    await Promise.all([
      commons(`generator=search&gsrnamespace=6&gsrlimit=24&gsrsearch=${encodeURIComponent(`"${a.name}"`)}`),
      commons(`generator=geosearch&ggsnamespace=6&ggslimit=24&ggsradius=2500&ggscoord=${a.lat}|${a.lon}`),
    ]);
  } catch { }
  return out.sort((x, y) => (x.kind === 'exterior' ? 0 : 1) - (y.kind === 'exterior' ? 0 : 1));
}

// ---------------------------------------------------------------- official chart sources
export function chartLinks(a, details) {
  const icao = a.icao, c = a.country, L = [];
  if (c === 'ES') {
    L.push({ name: 'ENAIRE AIP — AD 2 ' + icao + ' (cartas oficiales)', url: `https://aip.enaire.es/AIP/contenido_AIP/AD/AD2/${icao}/LE_AD_2_${icao}_en.pdf` });
    L.push({ name: 'ENAIRE insignia — visor AIP', url: 'https://aip.enaire.es/AIP/AIP-en.html' });
  }
  if (c === 'US') {
    L.push({ name: 'FAA — Airport Diagram / Terminal Procedures', url: `https://www.airnav.com/airport/${icao}` });
    L.push({ name: 'FAA NFDC Airport Data', url: `https://adip.faa.gov/agis/public/#/airportData/${icao.replace(/^K/, '')}` });
  }
  if (c === 'FR') L.push({ name: 'SIA France — eAIP', url: 'https://www.sia.aviation-civile.gouv.fr/' });
  if (c === 'GB') L.push({ name: 'NATS UK AIP', url: 'https://nats-uk.ead-it.com/cms-nats/opencms/en/Publications/AIP/' });
  if (c === 'DE') L.push({ name: 'DFS AIP Germany', url: 'https://aip.dfs.de/' });
  if (c === 'PT') L.push({ name: 'NAV Portugal — AIP', url: 'https://ais.nav.pt/online-eaip/' });
  if (c === 'IT') L.push({ name: 'ENAV — AIP Italia', url: 'https://onlineaip.enav.it/' });
  if (c === 'NL') L.push({ name: 'LVNL — AIP Netherlands', url: 'https://eaip.lvnl.nl/' });
  if (c === 'CH') L.push({ name: 'skyguide — AIP Switzerland', url: 'https://www.skybriefing.com/' });
  L.push({ name: 'ChartFox — cartas oficiales recopiladas', url: `https://chartfox.org/${icao}` });
  L.push({ name: 'SkyVector — aeropuerto y procedimientos', url: `https://skyvector.com/airport/${icao}` });
  L.push({ name: 'EUROCONTROL EAD Basic (AIP Europa)', url: 'https://www.ead.eurocontrol.int/cms-eadbasic/opencms/en/login/ead-basic/' });
  if (details?.home) L.push({ name: 'Web oficial del aeropuerto', url: details.home });
  return L;
}
