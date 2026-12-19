// Shared data relay used by the dev/preview server, the desktop app and the optional Cloudflare
// Worker. Some open aviation APIs (e.g. adsb.lol) do not send CORS headers, so browsers cannot call
// them directly. The relay forwards GET/POST requests to an allow-list of hosts only and passes back
// the body plus the rate-limit headers, so the client can respect each provider's limits.
export const RELAY_HOSTS = [
  'api.adsb.lol', 'api.airplanes.live', 'opendata.adsb.fi', 'opensky-network.org',
  'overpass-api.de', 'overpass.kumi.systems', 'aviationweather.gov', 'metar.vatsim.net',
  'api.open-meteo.com', 'services.swpc.noaa.gov', 'www.nhc.noaa.gov', 'api.planespotters.net',
];
export const PASS_HEADERS = ['content-type', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-rate-limit-remaining', 'retry-after'];

export function relayTarget(reqUrl) {
  const u = new URL(reqUrl, 'http://x');
  const target = u.searchParams.get('url');
  if (!target) return null;
  let t; try { t = new URL(target); } catch { return null; }
  if (t.protocol !== 'https:' || !RELAY_HOSTS.includes(t.hostname)) return null;
  return t.toString();
}

export async function relayFetch(target, method = 'GET', body, contentType) {
  const r = await fetch(target, {
    method, body: method === 'POST' ? body : undefined, signal: AbortSignal.timeout(method === 'POST' ? 60000 : 25000),
    headers: { 'User-Agent': 'StratosphereRadar/1.0 (+https://github.com/Pablodev-star/StratosphereRadar)', ...(contentType ? { 'Content-Type': contentType } : {}) },
  });
  const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': PASS_HEADERS.join(', '), 'Cache-Control': 'no-store' };
  for (const h of PASS_HEADERS) { const v = r.headers.get(h); if (v) headers[h] = v; }
  return { status: r.status, headers, body: Buffer.from(await r.arrayBuffer()) };
}

// Node http middleware (Vite dev/preview, Electron local server)
export function relayMiddleware() {
  return async (req, res, next) => {
    if (!req.url.startsWith('/relay')) return next();
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST', 'Access-Control-Allow-Headers': 'Content-Type' }); return res.end(); }
    const target = relayTarget(req.url);
    if (!target) { res.writeHead(403); return res.end('host not allowed'); }
    try {
      let body;
      if (req.method === 'POST') { const chunks = []; for await (const c of req) chunks.push(c); body = Buffer.concat(chunks); }
      const out = await relayFetch(target, req.method, body, req.headers['content-type']);
      res.writeHead(out.status, out.headers); res.end(out.body);
    } catch (e) { res.writeHead(502); res.end(String(e.message || e)); }
  };
}
