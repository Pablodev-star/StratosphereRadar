// Astronomy: real Sun and Moon positions, Earth rotation (GMST) and the celestial frame.
// Based on the NOAA / Meeus low-precision formulae (Sun < 0.01°, Moon ~0.3°).
import * as THREE from 'three';
import { DEG } from './geo.js';

export const AU = 149597870700;
export const SUN_RADIUS = 696340000;
export const MOON_RADIUS = 1737400;

export function julianDate(ms) { return ms / 86400000 + 2440587.5; }

// Greenwich Mean Sidereal Time in radians (IAU 1982).
export function gmst(ms) {
  const jd = julianDate(ms), T = (jd - 2451545.0) / 36525;
  let s = 280.46061837 + 360.98564736629 * (jd - 2451545) + 0.000387933 * T * T - (T * T * T) / 38710000;
  return (((s % 360) + 360) % 360) * DEG;
}

function obliquity(T) { return (23.439291 - 0.0130042 * T) * DEG; }

// Sun position in the Earth-centred inertial (equatorial J2000-ish of date) frame, metres.
export function sunEci(ms, out = new THREE.Vector3()) {
  const jd = julianDate(ms), T = (jd - 2451545.0) / 36525, n = jd - 2451545.0;
  const L = (280.460 + 0.9856474 * n) * DEG;
  const g = (357.528 + 0.9856003 * n) * DEG;
  const lam = L + (1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * DEG;
  const R = (1.00014 - 0.01671 * Math.cos(g) - 0.00014 * Math.cos(2 * g)) * AU;
  const eps = obliquity(T);
  return out.set(R * Math.cos(lam), R * Math.cos(eps) * Math.sin(lam), R * Math.sin(eps) * Math.sin(lam));
}

// Moon (Meeus ch. 47, main terms).
export function moonEci(ms, out = new THREE.Vector3()) {
  const jd = julianDate(ms), T = (jd - 2451545.0) / 36525;
  const Lp = (218.3164477 + 481267.88123421 * T) * DEG;
  const D = (297.8501921 + 445267.1114034 * T) * DEG;
  const M = (357.5291092 + 35999.0502909 * T) * DEG;
  const Mp = (134.9633964 + 477198.8675055 * T) * DEG;
  const F = (93.2720950 + 483202.0175233 * T) * DEG;
  const lon = Lp + (6.288774 * Math.sin(Mp) + 1.274027 * Math.sin(2 * D - Mp) + 0.658314 * Math.sin(2 * D)
    + 0.213618 * Math.sin(2 * Mp) - 0.185116 * Math.sin(M) - 0.114332 * Math.sin(2 * F)
    + 0.058793 * Math.sin(2 * D - 2 * Mp) + 0.057066 * Math.sin(2 * D - M - Mp) + 0.053322 * Math.sin(2 * D + Mp)) * DEG;
  const lat = (5.128122 * Math.sin(F) + 0.280602 * Math.sin(Mp + F) + 0.277693 * Math.sin(Mp - F) + 0.173237 * Math.sin(2 * D - F)) * DEG;
  const dist = (385000.56 - 20905.355 * Math.cos(Mp) - 3699.111 * Math.cos(2 * D - Mp) - 2955.968 * Math.cos(2 * D) - 569.925 * Math.cos(2 * Mp)) * 1000;
  const eps = obliquity(T);
  const x = dist * Math.cos(lat) * Math.cos(lon), y = dist * Math.cos(lat) * Math.sin(lon), z = dist * Math.sin(lat);
  return out.set(x, y * Math.cos(eps) - z * Math.sin(eps), y * Math.sin(eps) + z * Math.cos(eps));
}

// Rotation that takes ECI (celestial) vectors into ECEF (Earth-fixed): Rz(-GMST).
export function eciToEcefMatrix(ms, out = new THREE.Matrix4()) {
  return out.makeRotationZ(-gmst(ms));
}

export function sunEcef(ms, out = new THREE.Vector3()) {
  sunEci(ms, out); return out.applyMatrix4(eciToEcefMatrix(ms, _m));
}
export function moonEcef(ms, out = new THREE.Vector3()) {
  moonEci(ms, out); return out.applyMatrix4(eciToEcefMatrix(ms, _m));
}
const _m = new THREE.Matrix4();

// Moon illuminated fraction & phase angle helper.
export function moonPhase(ms) {
  const s = sunEci(ms, new THREE.Vector3()).normalize();
  const m = moonEci(ms, new THREE.Vector3()).normalize();
  const elong = Math.acos(THREE.MathUtils.clamp(s.dot(m), -1, 1));
  return (1 - Math.cos(elong)) / 2;
}

// Solar elevation at a location (degrees), used for airport lighting, UI, etc.
export function sunElevation(ms, latDeg, lonDeg) {
  const s = sunEcef(ms, new THREE.Vector3()).normalize();
  const lat = latDeg * DEG, lon = lonDeg * DEG;
  const up = new THREE.Vector3(Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat));
  return Math.asin(THREE.MathUtils.clamp(s.dot(up), -1, 1)) / DEG;
}
