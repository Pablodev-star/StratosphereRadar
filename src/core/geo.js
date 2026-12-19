// WGS84 geodesy. All world coordinates are ECEF metres (X towards lon 0 on the equator,
// Y towards lon 90°E, Z towards the north pole). three.js objects keep small local vertex
// coordinates and a double-precision position, so the scene stays precise down to millimetres.
import * as THREE from 'three';

export const WGS84_A = 6378137.0;
export const WGS84_F = 1 / 298.257223563;
export const WGS84_B = WGS84_A * (1 - WGS84_F);
export const WGS84_E2 = WGS84_F * (2 - WGS84_F);
export const DEG = Math.PI / 180;
export const NM = 1852;
export const FT = 0.3048;
export const KT = 0.514444;

export function geodeticToEcef(latDeg, lonDeg, h = 0, out = new THREE.Vector3()) {
  const lat = latDeg * DEG, lon = lonDeg * DEG;
  const sl = Math.sin(lat), cl = Math.cos(lat);
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sl * sl);
  return out.set((N + h) * cl * Math.cos(lon), (N + h) * cl * Math.sin(lon), (N * (1 - WGS84_E2) + h) * sl);
}

// Bowring's method, accurate to sub-millimetre for terrestrial heights.
export function ecefToGeodetic(p, out = { lat: 0, lon: 0, h: 0 }) {
  const x = p.x, y = p.y, z = p.z;
  const ep2 = (WGS84_A * WGS84_A - WGS84_B * WGS84_B) / (WGS84_B * WGS84_B);
  const r = Math.hypot(x, y);
  if (r < 1e-6) { out.lat = z >= 0 ? 90 : -90; out.lon = 0; out.h = Math.abs(z) - WGS84_B; return out; }
  const th = Math.atan2(z * WGS84_A, r * WGS84_B);
  const st = Math.sin(th), ct = Math.cos(th);
  const lat = Math.atan2(z + ep2 * WGS84_B * st * st * st, r - WGS84_E2 * WGS84_A * ct * ct * ct);
  const sl = Math.sin(lat);
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sl * sl);
  out.lat = lat / DEG; out.lon = Math.atan2(y, x) / DEG;
  out.h = r / Math.cos(lat) - N;
  if (Math.abs(lat) > 1.5) out.h = Math.abs(z) / Math.abs(sl) - N * (1 - WGS84_E2);
  return out;
}

// Geodetic surface normal (the "up" direction).
export function upAt(latDeg, lonDeg, out = new THREE.Vector3()) {
  const lat = latDeg * DEG, lon = lonDeg * DEG;
  return out.set(Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat));
}

// East-North-Up frame as a rotation matrix (columns: east, north, up).
export function enuMatrix(latDeg, lonDeg, out = new THREE.Matrix4()) {
  const lat = latDeg * DEG, lon = lonDeg * DEG;
  const sl = Math.sin(lat), cl = Math.cos(lat), so = Math.sin(lon), co = Math.cos(lon);
  out.set(
    -so, -sl * co, cl * co, 0,
    co, -sl * so, cl * so, 0,
    0, cl, sl, 0,
    0, 0, 0, 1);
  return out;
}

// Local frame for an object at lat/lon/h: position + rotation so that local
// +X = east, +Y = up, -Z = north (three.js "forward" convention) — handy for models.
const _m = new THREE.Matrix4();
export function placeObject(obj, lat, lon, h, headingDeg = 0, pitchDeg = 0, rollDeg = 0) {
  geodeticToEcef(lat, lon, h, obj.position);
  const e = new THREE.Vector3(), n = new THREE.Vector3(), u = new THREE.Vector3();
  enuMatrix(lat, lon, _m).extractBasis(e, n, u);
  // basis: x=east, y=up, z=south
  const s = n.clone().negate();
  _m.makeBasis(e, u, s);
  obj.quaternion.setFromRotationMatrix(_m);
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitchDeg * DEG, -headingDeg * DEG, -rollDeg * DEG, 'YXZ'));
  obj.quaternion.multiply(q);
  return obj;
}

export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371008.8;
  const dLat = (lat2 - lat1) * DEG, dLon = (lon2 - lon1) * DEG;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function bearing(lat1, lon1, lat2, lon2) {
  const y = Math.sin((lon2 - lon1) * DEG) * Math.cos(lat2 * DEG);
  const x = Math.cos(lat1 * DEG) * Math.sin(lat2 * DEG) - Math.sin(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.cos((lon2 - lon1) * DEG);
  return (Math.atan2(y, x) / DEG + 360) % 360;
}

// Move along a great circle (spherical, good to <0.3% which is far below ADS-B error).
export function destination(lat, lon, brgDeg, dist, out = { lat: 0, lon: 0 }) {
  const R = 6371008.8, d = dist / R, b = brgDeg * DEG, p1 = lat * DEG, l1 = lon * DEG;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  out.lat = p2 / DEG; out.lon = ((l2 / DEG + 540) % 360) - 180;
  return out;
}

// Local tangent-plane offsets (metres) around a reference point.
export function toLocalEN(lat0, lon0, lat, lon) {
  const mLat = 111132.92 - 559.82 * Math.cos(2 * lat0 * DEG) + 1.175 * Math.cos(4 * lat0 * DEG);
  const mLon = 111412.84 * Math.cos(lat0 * DEG) - 93.5 * Math.cos(3 * lat0 * DEG);
  return [(lon - lon0) * mLon, (lat - lat0) * mLat];
}
export function fromLocalEN(lat0, lon0, e, n) {
  const mLat = 111132.92 - 559.82 * Math.cos(2 * lat0 * DEG) + 1.175 * Math.cos(4 * lat0 * DEG);
  const mLon = 111412.84 * Math.cos(lat0 * DEG) - 93.5 * Math.cos(3 * lat0 * DEG);
  return [lat0 + n / mLat, lon0 + e / mLon];
}

// Web Mercator tiling helpers.
export const MERC_MAX_LAT = 85.0511287798;
export function tileToLon(x, z) { return (x / 2 ** z) * 360 - 180; }
export function tileToLat(y, z) { const n = Math.PI - (2 * Math.PI * y) / 2 ** z; return Math.atan(Math.sinh(n)) / DEG; }
export function lonToTileX(lon, z) { return ((lon + 180) / 360) * 2 ** z; }
export function latToTileY(lat, z) {
  const l = Math.max(-MERC_MAX_LAT, Math.min(MERC_MAX_LAT, lat)) * DEG;
  return ((1 - Math.log(Math.tan(l) + 1 / Math.cos(l)) / Math.PI) / 2) * 2 ** z;
}
