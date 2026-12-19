import './ui/style.css';
import { Engine } from './core/engine.js';
import { clock } from './core/clock.js';

const params = new URLSearchParams(location.search);
const canvas = document.getElementById('view');
const engine = new Engine(canvas, { preserveDrawingBuffer: params.has('shot'), resScale: +(params.get('res') || 1) });
window.engine = engine;

// deep links: ?lat=..&lon=..&range=..&tilt=..&heading=..&t=ISO
if (params.has('t')) clock.setTime(Date.parse(params.get('t')));
const c = engine.controls;
if (params.has('lat')) {
  c.target.lat = +params.get('lat'); c.target.lon = +params.get('lon');
  c.range = +(params.get('range') || 5000); c.tilt = +(params.get('tilt') || 0); c.heading = +(params.get('heading') || 0);
}
