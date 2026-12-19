// Imagery providers (Web Mercator XYZ tiles). The globe itself (geometry, LOD, lighting,
// atmosphere) is our own; providers only supply pixels.
export const PROVIDERS = {
  s2: {
    name: 'Sentinel-2 cloudless (EOX)',
    url: 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/GoogleMapsCompatible/{z}/{y}/{x}.jpg',
    fallbackUrl: 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/GoogleMapsCompatible/{z}/{y}/{x}.jpg',
    maxZoom: 15,
    attribution: 'Sentinel-2 cloudless — https://s2maps.eu by EOX IT Services GmbH (contains modified Copernicus Sentinel data)',
  },
  esri: {
    name: 'Esri World Imagery',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maxZoom: 19,
    attribution: 'Esri, Maxar, Earthstar Geographics, and the GIS User Community',
  },
};

// Hybrid: Sentinel-2 cloudless for the planet, a high resolution source when very close.
export function imageryUrl(mode, z, x, y) {
  if (mode === 'hybrid' && z >= 15) return { url: fill(PROVIDERS.esri.url, z, x, y), maxZoom: 19 };
  if (mode === 'esri') return { url: fill(PROVIDERS.esri.url, z, x, y), maxZoom: 19 };
  return { url: fill(PROVIDERS.s2.url, z, x, y), fallback: fill(PROVIDERS.s2.fallbackUrl, z, x, y), maxZoom: PROVIDERS.s2.maxZoom };
}
export function maxImageryZoom(mode) { return mode === 's2' ? PROVIDERS.s2.maxZoom : 19; }
function fill(t, z, x, y) { return t.replace('{z}', z).replace('{x}', x).replace('{y}', y); }

// Small priority queue with concurrency limit + abort support.
export class FetchQueue {
  constructor(max = 10) { this.max = max; this.active = 0; this.queue = []; }
  push(job) { this.queue.push(job); this.pump(); }
  pump() {
    if (this.active >= this.max || !this.queue.length) return;
    this.queue.sort((a, b) => b.priority() - a.priority());
    while (this.active < this.max && this.queue.length) {
      const job = this.queue.shift();
      if (job.cancelled?.()) { job.onCancel?.(); continue; }
      this.active++;
      job.run().finally(() => { this.active--; this.pump(); });
    }
  }
}
