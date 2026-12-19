import * as THREE from 'three';
import { ATMO_COMMON, ATMO_LOOKUP } from '../render/atmosphereGLSL.js';

export const SURFACE_LIGHTING = /* glsl */`
uniform vec3 uSunDir;
uniform float uSunI;
uniform vec3 uMoonDir;
uniform float uMoonI;
// irradiance on a surface with normal n at world position p (ECEF)
vec3 skyIrradiance(vec3 pa, vec3 n) {
  vec3 up = normalize(pa);
  float mu = dot(up, uSunDir);
  float day = smoothstep(-0.03, 0.25, mu);
  vec3 skyCol = mix(vec3(0.30, 0.38, 0.60), vec3(0.24, 0.32, 0.50), day);
  float hemi = 0.5 + 0.5 * dot(n, up);
  // twilight: measured horizontal illuminance vs. solar altitude (lux, log10):
  // 0 deg ~400 lx, -6 deg (civil) ~3 lx, -12 deg (nautical) ~0.01 lx, -18 deg and below ~0.001 lx (airglow + stars)
  float alt = degrees(asin(clamp(mu, -1.0, 1.0)));
  float lg = alt >= -6.0 ? mix(0.5, 2.6, clamp((alt + 6.0) / 6.0, 0.0, 1.0))
           : alt >= -12.0 ? mix(-2.0, 0.5, (alt + 12.0) / 6.0)
           : mix(-3.0, -2.0, clamp((alt + 18.0) / 6.0, 0.0, 1.0));
  vec3 twilight = vec3(0.6, 0.78, 1.25) * pow(10.0, lg) / 5000.0 * (1.0 - day);
  return (uSunI * skyCol * 0.30 * day * (0.25 + 0.75 * clamp(mu, 0.0, 1.0)) + twilight) * hemi
       + uMoonI * vec3(0.35, 0.40, 0.55) * 0.08 * max(dot(up, uMoonDir), 0.0);
}
vec3 directIrradiance(vec3 pa, vec3 n) {
  vec3 T = sunTransmittance(pa, uSunDir);
  vec3 moon = uMoonI * vec3(0.9, 0.95, 1.0) * max(dot(n, uMoonDir), 0.0) * smoothstep(-0.02, 0.05, dot(normalize(pa), uMoonDir));
  return uSunI * T * max(dot(n, uSunDir), 0.0) + moon;
}
`;

export const terrainShared = {
  uSunDir: { value: new THREE.Vector3(1, 0, 0) },
  uSunI: { value: 20 },
  uMoonDir: { value: new THREE.Vector3(0, 1, 0) },
  uMoonI: { value: 0 },
  uTransLUT: { value: null },
  uMsLUT: { value: null },
  uNightLevel: { value: 1 },
  uOverlay: { value: null },
  uOverlayOn: { value: 0 },
  uOverlayAlpha: { value: 0.65 },
  uCloudCov: { value: null },
  uCloudShadowOn: { value: 0 },
  uCloudAdvect: { value: new THREE.Vector2() },
  uTime: { value: 0 },
};

const VERT = /* glsl */`
#include <common>
#include <logdepthbuf_pars_vertex>
attribute vec2 latlon;
attribute float height;
uniform vec4 uUvT;
varying vec2 vUv;
varying vec2 vUvLocal;
varying vec3 vNormalW;
varying vec3 vPosW;
varying vec2 vLatLon;
varying float vHeight;
void main() {
  vUvLocal = uv;
  vUv = uv * uUvT.zw + uUvT.xy;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vPosW = wp.xyz;
  vNormalW = normal;
  vLatLon = latlon;
  vHeight = height;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  #include <logdepthbuf_vertex>
}`;

const FRAG = /* glsl */`
precision highp float;
#include <common>
#include <logdepthbuf_pars_fragment>
${ATMO_COMMON}
${ATMO_LOOKUP}
${SURFACE_LIGHTING}
uniform sampler2D uMap;
uniform float uHasMap;
uniform sampler2D uNight;
uniform vec4 uNightT;
uniform float uHasNight;
uniform float uNightLevel;
uniform sampler2D uOverlay;
uniform float uOverlayOn;
uniform float uOverlayAlpha;
uniform sampler2D uCloudCov;
uniform float uCloudShadowOn;
uniform vec2 uCloudAdvect;
uniform float uTime;
varying vec2 vUv;
varying vec2 vUvLocal;
varying vec3 vNormalW;
varying vec3 vPosW;
varying vec2 vLatLon;
varying float vHeight;

vec3 fallbackAlbedo(float h, float lat) {
  if (h < 0.0) return vec3(0.01, 0.035, 0.07);
  vec3 c = mix(vec3(0.10, 0.13, 0.06), vec3(0.25, 0.21, 0.15), smoothstep(200.0, 2500.0, h));
  c = mix(c, vec3(0.8), smoothstep(3500.0, 5000.0, h) + smoothstep(68.0, 75.0, abs(lat)));
  return c;
}
vec2 llToEquirect(vec2 ll) { return vec2(ll.y / 360.0 + 0.5, 0.5 + ll.x / 180.0); }

void main() {
  #include <logdepthbuf_fragment>
  vec3 n = normalize(vNormalW);
  vec3 pa = toAtmo(vPosW);
  vec3 up = normalize(pa);
  vec3 albedo = uHasMap > 0.5 ? texture2D(uMap, vUv).rgb : fallbackAlbedo(vHeight, vLatLon.x);
  bool water = vHeight < 0.0;

  vec3 E = directIrradiance(pa, n);
  // cloud shadows from the live cloud field
  if (uCloudShadowOn > 0.5) {
    float mu = max(dot(up, uSunDir), 0.05);
    vec3 sp = vPosW + uSunDir * (1800.0 / mu);
    float lat = degrees(asin(clamp(normalize(sp).z, -1.0, 1.0)));
    float lon = degrees(atan(sp.y, sp.x));
    vec4 cov = texture2D(uCloudCov, llToEquirect(vec2(lat, lon)) - uCloudAdvect);
    float c = max(cov.r, max(cov.g * 0.8, cov.b * 0.35));
    E *= 1.0 - 0.75 * smoothstep(0.15, 0.95, c);
  }
  vec3 col = albedo / PI * (E + skyIrradiance(pa, n));

  if (water) {
    vec3 V = normalize(cameraPosition - vPosW);
    vec3 H = normalize(V + uSunDir);
    float nh = max(dot(up, H), 0.0);
    float rough = 0.06;
    float a2 = rough * rough;
    float D = a2 / (PI * pow(nh * nh * (a2 - 1.0) + 1.0, 2.0));
    float fres = 0.02 + 0.98 * pow(1.0 - max(dot(V, up), 0.0), 5.0);
    vec3 T = sunTransmittance(pa, uSunDir);
    col += uSunI * T * D * fres * max(dot(up, uSunDir), 0.0) * 0.25;
    col += skyIrradiance(pa, up) * fres * 0.25;
  }
  // night lights built from OpenStreetMap features
  if (uHasNight > 0.5) {
    float night = smoothstep(0.08, -0.12, dot(up, uSunDir));
    vec3 nl = texture2D(uNight, uNightT.xy + vUvLocal * uNightT.zw).rgb;
    col += nl * nl * night * uNightLevel * 1.4;
  }
  if (uOverlayOn > 0.5) {
    vec4 ov = texture2D(uOverlay, llToEquirect(vLatLon));
    float lit = 0.35 + 0.65 * smoothstep(-0.2, 0.3, dot(up, uSunDir));
    col = mix(col, ov.rgb * ov.rgb * uSunI * 0.06 * lit + ov.rgb * 0.004, ov.a * uOverlayAlpha);
  }
  gl_FragColor = vec4(col, 1.0);
}`;

const blank = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
blank.needsUpdate = true;
export const BLANK_TEXTURE = blank;

export function createTerrainMaterial() {
  const m = new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: FRAG,
    uniforms: {
      ...terrainShared,
      uMap: { value: blank }, uHasMap: { value: 0 }, uUvT: { value: new THREE.Vector4(0, 0, 1, 1) },
      uNight: { value: blank }, uHasNight: { value: 0 }, uNightT: { value: new THREE.Vector4(0, 0, 1, 1) },
    },
  });
  m.extensions = {};
  return m;
}
