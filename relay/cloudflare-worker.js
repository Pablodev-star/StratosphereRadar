// Optional relay for the hosted (GitHub Pages) version. Deploy for free with
//   npx wrangler deploy relay/cloudflare-worker.js --name stratosphere-relay
// then paste the worker URL into Ajustes → Relé de datos.
const HOSTS = ['api.adsb.lol', 'api.airplanes.live', 'opendata.adsb.fi', 'opensky-network.org', 'overpass-api.de', 'overpass.kumi.systems',
  'aviationweather.gov', 'metar.vatsim.net', 'api.open-meteo.com', 'services.swpc.noaa.gov', 'www.nhc.noaa.gov', 'api.planespotters.net'];
const PASS = ['content-type', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-rate-limit-remaining', 'retry-after'];
export default {
  async fetch(req) {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Expose-Headers': PASS.join(', ') };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const target = new URL(req.url).searchParams.get('url');
    let t; try { t = new URL(target); } catch { return new Response('bad url', { status: 400, headers: cors }); }
    if (t.protocol !== 'https:' || !HOSTS.includes(t.hostname)) return new Response('host not allowed', { status: 403, headers: cors });
    const r = await fetch(t, { method: req.method, body: req.method === 'POST' ? await req.arrayBuffer() : undefined, headers: { 'Content-Type': req.headers.get('content-type') || '', 'User-Agent': 'StratosphereRadar/1.0' } });
    const h = new Headers(cors);
    for (const k of PASS) { const v = r.headers.get(k); if (v) h.set(k, v); }
    h.set('Cache-Control', 'no-store');
    return new Response(r.body, { status: r.status, headers: h });
  },
};
