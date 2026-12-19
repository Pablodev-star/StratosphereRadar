// Builds compact airport datasets from OurAirports (public domain).
// Usage: node scripts/build-airports.mjs [dirWithCsvs]
// Without a directory it downloads the CSVs from the OurAirports GitHub mirror.
import fs from 'node:fs';
import path from 'node:path';

const SRC = 'https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/';
const OUT = path.resolve('public/data');
const srcDir = process.argv[2];

async function load(name) {
  if (srcDir) return fs.readFileSync(path.join(srcDir, name + '.csv'), 'utf8');
  const r = await fetch(SRC + name + '.csv');
  if (!r.ok) throw new Error(name + ' ' + r.status);
  return r.text();
}

function parseCSV(text) {
  const rows = []; let row = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else if (c !== '\r') f += c;
  }
  if (f.length || row.length) { row.push(f); rows.push(row); }
  const head = rows.shift();
  return rows.filter(r => r.length === head.length).map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

const num = (v, d = 4) => (v === '' || v == null ? null : +(+v).toFixed(d));
const TYPES = { large_airport: 0, medium_airport: 1, small_airport: 2, seaplane_base: 3 };

const airports = parseCSV(await load('airports'));
const runways = parseCSV(await load('runways'));
const freqs = parseCSV(await load('airport-frequencies'));
const countries = parseCSV(await load('countries'));

const keep = new Map();
for (const a of airports) {
  if (!(a.type in TYPES)) continue;
  keep.set(a.ident, a);
}

// Index: one row per airport, sorted by importance so the client can show big ones first.
const index = [...keep.values()]
  .sort((a, b) => TYPES[a.type] - TYPES[b.type] || (b.scheduled_service === 'yes') - (a.scheduled_service === 'yes'))
  .map(a => [
    a.ident, a.icao_code || a.gps_code || '', a.iata_code || '', a.name,
    num(a.latitude_deg, 5), num(a.longitude_deg, 5), a.elevation_ft === '' ? 0 : +a.elevation_ft,
    TYPES[a.type], a.iso_country, a.municipality, a.scheduled_service === 'yes' ? 1 : 0,
  ]);

const shards = {};
const shardOf = id => id.slice(0, 2).toUpperCase().replace(/[^A-Z0-9]/g, '_');
function rec(id) {
  const a = keep.get(id); if (!a) return null;
  const s = (shards[shardOf(id)] ||= {});
  return (s[id] ||= { home: a.home_link || '', wiki: a.wikipedia_link || '', region: a.iso_region, kw: a.keywords || '', rwy: [], freq: [] });
}
for (const r of runways) {
  if (r.closed === '1') continue;
  const o = rec(r.airport_ident); if (!o) continue;
  o.rwy.push({
    len: num(r.length_ft, 0), wid: num(r.width_ft, 0), sfc: r.surface, lit: r.lighted === '1' ? 1 : 0,
    le: { id: r.le_ident, lat: num(r.le_latitude_deg, 6), lon: num(r.le_longitude_deg, 6), elev: num(r.le_elevation_ft, 0), hdg: num(r.le_heading_degT, 1), dth: num(r.le_displaced_threshold_ft, 0) },
    he: { id: r.he_ident, lat: num(r.he_latitude_deg, 6), lon: num(r.he_longitude_deg, 6), elev: num(r.he_elevation_ft, 0), hdg: num(r.he_heading_degT, 1), dth: num(r.he_displaced_threshold_ft, 0) },
  });
}
for (const f of freqs) {
  const o = rec(f.airport_ident); if (!o) continue;
  o.freq.push([f.type, f.description, +f.frequency_mhz]);
}

fs.mkdirSync(path.join(OUT, 'ap'), { recursive: true });
fs.writeFileSync(path.join(OUT, 'airports.json'), JSON.stringify(index));
fs.writeFileSync(path.join(OUT, 'countries.json'), JSON.stringify(Object.fromEntries(countries.map(c => [c.code, c.name]))));
for (const [k, v] of Object.entries(shards)) fs.writeFileSync(path.join(OUT, 'ap', k + '.json'), JSON.stringify(v));
console.log('airports', index.length, 'shards', Object.keys(shards).length);
