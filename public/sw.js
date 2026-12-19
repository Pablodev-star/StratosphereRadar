// Stratosphere Radar service worker: installable offline shell + tile cache.
// Live data (ADS-B, METAR, weather) is never cached; map/terrain/OSM tiles are kept for fast revisits.
const VERSION = 'sr-v1';
const SHELL = `${VERSION}-shell`, TILES = `${VERSION}-tiles`, DATA = `${VERSION}-data`;
const MAX_TILES = 4000;
const TILE_HOSTS = ['tiles.maps.eox.at', 'server.arcgisonline.com', 's3.amazonaws.com', 'tiles.openfreemap.org'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(['./', './index.html', './manifest.webmanifest', './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => !k.startsWith(VERSION)).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

let trimTimer = null;
function trimLater() {
  if (trimTimer) return;
  trimTimer = setTimeout(async () => {
    trimTimer = null;
    const c = await caches.open(TILES), keys = await c.keys();
    for (let i = 0; i < keys.length - MAX_TILES; i++) await c.delete(keys[i]);
  }, 20000);
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  const url = new URL(req.url);
  // app navigation: network first, offline fallback to the cached shell
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then(r => { const copy = r.clone(); caches.open(SHELL).then(c => c.put('./index.html', copy)); return r; }).catch(() => caches.match('./index.html')));
    return;
  }
  // map imagery, terrain and OSM vector tiles: cache first
  if (TILE_HOSTS.includes(url.hostname) && !url.hostname.startsWith('noaa')) {
    if (url.hostname === 's3.amazonaws.com' && !url.pathname.startsWith('/elevation-tiles-prod/')) return;
    e.respondWith(caches.open(TILES).then(async c => {
      const hit = await c.match(req);
      if (hit) return hit;
      const r = await fetch(req);
      if (r.ok) { c.put(req, r.clone()); trimLater(); }
      return r;
    }));
    return;
  }
  if (url.origin !== location.origin) return; // live APIs: straight to the network
  if (url.pathname.includes('/relay')) return;
  // hashed build assets: immutable
  if (url.pathname.includes('/assets/')) {
    e.respondWith(caches.open(SHELL).then(async c => (await c.match(req)) || fetch(req).then(r => { if (r.ok) c.put(req, r.clone()); return r; })));
    return;
  }
  // static data (airports, stars...): stale while revalidate
  e.respondWith(caches.open(DATA).then(async c => {
    const hit = await c.match(req);
    const net = fetch(req).then(r => { if (r.ok) c.put(req, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
