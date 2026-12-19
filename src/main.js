import './ui/style.css';
import { Engine } from './core/engine.js';
import { clock } from './core/clock.js';
import { App } from './app.js';

const params = new URLSearchParams(location.search);
const canvas = document.getElementById('view');
const quality = localStorage.getItem('sr.quality');
const engine = new Engine(canvas, {
  preserveDrawingBuffer: params.has('shot'), resScale: +(params.get('res') || 1),
  imagery: localStorage.getItem('sr.imagery') || 's2', quality: quality != null ? +quality : undefined,
});
window.engine = engine;
const app = new App(engine);
window.app = app;

// deep links: ?lat=..&lon=..&range=..&tilt=..&heading=..&t=ISO&ap=ICAO
if (params.has('t')) clock.setTime(Date.parse(params.get('t')));
const c = engine.controls;
if (params.has('lat')) {
  c.target.lat = +params.get('lat'); c.target.lon = +params.get('lon');
  c.range = +(params.get('range') || 5000); c.tilt = +(params.get('tilt') || 0); c.heading = +(params.get('heading') || 0);
}
if (params.has('ap')) app.airports.db.ready.then(() => { const a = app.airports.db.get(params.get('ap').toUpperCase()); if (a) app.ui.selectAirport(a, !params.has('lat')); });

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('./sw.js').catch(() => { });
