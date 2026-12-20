// Network helper: direct CORS requests where providers allow it, otherwise through the data relay
// (local dev/preview server, desktop app, or a user-deployed Cloudflare Worker).
// Hosts that send no CORS headers (or need a key in the browser): only usable through a relay.
export const NO_CORS = new Set(['api.adsb.lol', 'opendata.adsb.fi', 'api.airplanes.live']);
const relayFailed = { v: false };

export function relayBase() {
  const custom = localStorage.getItem('sr.relay');
  if (custom) return custom.replace(/\/$/, '');
  // relay baked in at build time (GitHub Pages: repository variable RELAY_URL)
  if (import.meta.env.VITE_RELAY) return String(import.meta.env.VITE_RELAY).replace(/\/$/, '');
  if (window.SR_DESKTOP || /^(localhost|127\.|192\.168\.|10\.)/.test(location.hostname)) return new URL('relay', location.origin + '/').toString();
  return null;
}
export const hasRelay = () => !!relayBase() && !relayFailed.v;
export const viaRelay = url => `${relayBase()}?url=${encodeURIComponent(url)}`;

export async function apiFetch(url, opts = {}) {
  const host = new URL(url).hostname;
  // never let a stalled provider block a polling loop
  if (!opts.signal) opts = { ...opts, signal: AbortSignal.timeout(opts.timeout || 20000) };
  const relay = relayBase();
  const useRelayFirst = relay && !relayFailed.v && (NO_CORS.has(host) || opts.relayFirst);
  if (useRelayFirst) {
    try { const r = await fetch(viaRelay(url), opts); if (r.status !== 403 || r.headers.get('content-type')) return r; } catch { }
  }
  try { return await fetch(url, opts); }
  catch (e) {
    if (relay && !useRelayFirst) return fetch(viaRelay(url), opts);
    throw e;
  }
}
