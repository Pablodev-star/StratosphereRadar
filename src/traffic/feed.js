// Live ADS-B providers with automatic fallback and request budgeting.
//  - adsb.lol (open data, ODbL): regional queries (<=250 NM), includes type & registration.
//  - OpenSky Network (anonymous REST): global snapshot, limited daily credits, used for zoomed-out views,
//    and the regional source when there is no relay (it is the only open feed that browsers may call directly).
import { NM, KT, FT } from '../core/geo.js';
import { apiFetch, hasRelay } from '../core/net.js';

const now = () => Date.now();

function fromReadsb(a, t) {
  if (a.lat == null || a.lon == null) return null;
  const ground = a.alt_baro === 'ground';
  return {
    hex: a.hex?.toLowerCase(), callsign: (a.flight || '').trim(), reg: a.r || '', type: a.t || '', cat: a.category || '',
    desc: a.desc || '', owner: a.ownOp || '',
    lat: a.lat, lon: a.lon,
    altBaro: ground ? null : (typeof a.alt_baro === 'number' ? a.alt_baro * FT : null),
    altGeom: typeof a.alt_geom === 'number' ? a.alt_geom * FT : null,
    ground, gs: (a.gs ?? 0) * KT, track: a.track ?? a.true_heading ?? a.nav_heading ?? 0,
    vs: ((a.geom_rate ?? a.baro_rate ?? 0) * FT) / 60, squawk: a.squawk || '', emergency: a.emergency && a.emergency !== 'none' ? a.emergency : '',
    ias: a.ias, tas: a.tas, mach: a.mach, roll: a.roll, navAlt: a.nav_altitude_mcp ?? a.nav_altitude_fms, navQnh: a.nav_qnh, navHdg: a.nav_heading,
    oat: a.oat, windDir: a.wd, windSpd: a.ws, rssi: a.rssi, mlat: (a.mlat || []).length > 0, tisb: (a.tisb || []).length > 0,
    t: t - (a.seen_pos ?? a.seen ?? 0) * 1000, src: 'adsb.lol',
  };
}

function fromOpenSky(s, t) {
  if (s[5] == null || s[6] == null) return null;
  return {
    hex: s[0], callsign: (s[1] || '').trim(), reg: '', type: '', cat: s[17] != null ? 'A' + Math.max(0, s[17] - 1) : '',
    lat: s[6], lon: s[5], altBaro: s[7], altGeom: s[13], ground: !!s[8], gs: s[9] ?? 0, track: s[10] ?? 0, vs: s[11] ?? 0,
    squawk: s[14] || '', t: (s[3] ?? t / 1000) * 1000, src: 'OpenSky', country: s[2],
  };
}

export class TrafficFeed {
  constructor(onData) {
    this.onData = onData;
    this.status = { source: '—', last: 0, count: 0, error: '' };
    this.region = null; // { lat, lon, radiusNm }
    this.globalWanted = false;
    this.lastRegional = 0; this.lastGlobal = 0;
    this.regionalInterval = 4000; this.baseInterval = 4000;
    this.globalInterval = 75000;
    this.openskyRemaining = Infinity;
    this.busyR = false; this.busyG = false;
    this.failR = 0;
    this.timer = setInterval(() => this.poll(), 500);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.poll(true); });
  }
  setView(lat, lon, viewRadiusM) {
    const nm = viewRadiusM / NM;
    this.globalWanted = nm > 400;
    this.region = { lat, lon, radiusNm: Math.max(20, Math.min(250, nm)) };
  }
  async poll(force) {
    if (this.enabled === false) return;
    if (document.hidden) return;
    const t = now();
    if (this.region && !this.busyR && (force || t - this.lastRegional > this.regionalInterval * (1 + this.failR))) this.fetchRegional();
    if (this.globalWanted && !this.busyG && (force || t - this.lastGlobal > (hasRelay() ? this.globalInterval : Math.max(this.globalInterval, 600000))) && this.openskyRemaining > 8) this.fetchGlobal();
  }
  // Adapt the polling interval to the provider's published budget (x-ratelimit-* headers) so the
  // daily quota is never exhausted; dead reckoning fills the gaps between updates.
  respectLimits(r) {
    const rem = +r.headers.get('x-ratelimit-remaining'), reset = +r.headers.get('x-ratelimit-reset');
    if (r.headers.has('x-ratelimit-remaining') && reset > 0) {
      this.regionalInterval = Math.min(120000, Math.max(this.baseInterval, (reset / Math.max(1, rem - 5)) * 1000 * 1.15));
    }
    if (r.status === 429) this.regionalInterval = Math.min(300000, Math.max(30000, (+r.headers.get('retry-after') || 60) * 1000));
  }
  // No relay (e.g. the GitHub Pages build without RELAY_URL): OpenSky bounding-box query, paced to the
  // anonymous daily credit budget (1 credit per small box); dead reckoning bridges the gaps.
  async fetchRegionalOpenSky() {
    const { lat, lon, radiusNm } = this.region;
    const dLat = Math.min(4.5, radiusNm * NM / 111000), dLon = Math.min(5.5, dLat / Math.max(0.2, Math.cos(lat * Math.PI / 180)));
    // keep the box inside valid ranges (poles, antimeridian); one box per request keeps it at 1 credit
    const cl = (v, a) => Math.max(-a, Math.min(a, v)).toFixed(3);
    const url = `https://opensky-network.org/api/states/all?lamin=${cl(lat - dLat, 90)}&lomin=${cl(lon - dLon, 180)}&lamax=${cl(lat + dLat, 90)}&lomax=${cl(lon + dLon, 180)}`;
    const r = await apiFetch(url, { cache: 'no-store' });
    const rem = r.headers.get('X-Rate-Limit-Remaining');
    if (rem != null) this.openskyRemaining = +rem;
    if (r.status === 429) {
      const wait = +r.headers.get('X-Rate-Limit-Retry-After-Seconds') || 1800;
      this.regionalInterval = Math.min(6 * 3600e3, wait * 1000);
      throw new Error('OpenSky: límite diario agotado');
    }
    if (!r.ok) throw new Error('OpenSky HTTP ' + r.status);
    // spread what is left of today's credits over the rest of the UTC day
    const d = new Date(), toMidnight = 86400e3 - (d.getTime() % 86400e3);
    this.regionalInterval = rem != null ? Math.max(12000, toMidnight / Math.max(1, +rem - 10)) : 90000;
    const j = await r.json();
    const t = (j.time ?? now() / 1000) * 1000;
    const list = (j.states || []).map(s => fromOpenSky(s, t)).filter(Boolean);
    this.failR = 0;
    this.status = { source: 'opensky-network.org', last: now(), count: list.length, error: '', noRelay: true };
    this.onData(list, 'regional', { lat, lon, radiusNm });
  }
  async fetchRegional() {
    this.busyR = true; this.lastRegional = now();
    const relay = hasRelay();
    if (relay && this._openskyMode) { this.regionalInterval = this.baseInterval; this.failR = 0; } // back on a relay: drop OpenSky pacing
    this._openskyMode = !relay;
    if (!relay) {
      try { await this.fetchRegionalOpenSky(); }
      catch (e) { this.status.error = String(e.message || e); this.status.noRelay = true; this.failR = Math.min(6, this.failR + 1); }
      this.busyR = false; return;
    }
    const { lat, lon, radiusNm } = this.region;
    const urls = [
      `https://api.adsb.lol/v2/point/${lat.toFixed(3)}/${lon.toFixed(3)}/${Math.round(radiusNm)}`,
      `https://api.airplanes.live/v2/point/${lat.toFixed(3)}/${lon.toFixed(3)}/${Math.round(radiusNm)}`,
      `https://opendata.adsb.fi/api/v2/lat/${lat.toFixed(3)}/lon/${lon.toFixed(3)}/dist/${Math.round(Math.min(250, radiusNm))}`,
    ];
    for (const url of urls) {
      try {
        const r = await apiFetch(url, { cache: 'no-store' });
        this.respectLimits(r);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        const t = j.now ?? now();
        const list = (j.ac || j.aircraft || []).map(a => fromReadsb(a, t)).filter(Boolean);
        this.failR = 0;
        this.status = { source: new URL(url).host, last: now(), count: list.length, error: '' };
        this.onData(list, 'regional', { lat, lon, radiusNm });
        this.busyR = false; return;
      } catch (e) { this.status.error = String(e.message || e); }
    }
    this.failR = Math.min(6, this.failR + 1);
    this.busyR = false;
  }
  async fetchGlobal() {
    this.busyG = true; this.lastGlobal = now();
    try {
      const r = await apiFetch('https://opensky-network.org/api/states/all?extended=1', { cache: 'no-store' });
      const rem = r.headers.get('X-Rate-Limit-Remaining');
      if (rem != null) this.openskyRemaining = +rem;
      if (r.status === 429) { this.globalInterval = 30 * 60000; throw new Error('OpenSky rate limit'); }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const t = (j.time ?? now() / 1000) * 1000;
      const list = (j.states || []).map(s => fromOpenSky(s, t)).filter(Boolean);
      this.onData(list, 'global');
      this.status.globalCount = list.length; this.status.globalLast = now();
    } catch (e) { this.status.globalError = String(e.message || e); }
    this.busyG = false;
  }
}
