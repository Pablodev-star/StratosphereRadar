// Shared physically-inspired surface material for everything on the ground or in the air
// (aircraft, buildings, terminals, towers, vehicles...). Lit by the real sun through the
// atmosphere transmittance, sky ambient, moonlight and up to 16 nearby point lights.
import * as THREE from 'three';
import { ATMO_COMMON, ATMO_LOOKUP } from './atmosphereGLSL.js';
import { SURFACE_LIGHTING, terrainShared } from '../globe/terrainMaterial.js';

export const localLights = {
  uLightPos: { value: Array.from({ length: 16 }, () => new THREE.Vector3()) },
  uLightCol: { value: Array.from({ length: 16 }, () => new THREE.Vector3()) },
  uLightCount: { value: 0 },
};

const VERT = /* glsl */`
#include <common>
#include <logdepthbuf_pars_vertex>
varying vec3 vViewPos;
varying vec3 vNormalV;
varying vec3 vPosW;
varying vec3 vNormalW;
varying vec2 vUv;
varying vec3 vColor;
varying float vWindow;
attribute float window;
uniform float uBias;
void main() {
  mat4 mm = modelMatrix;
  mat4 mv = modelViewMatrix;
  #ifdef USE_INSTANCING
    mm = modelMatrix * instanceMatrix;
    mv = modelViewMatrix * instanceMatrix;
  #endif
  vec4 p = mv * vec4(position, 1.0);
  p.xyz *= 1.0 - uBias; // decal bias: pull ground overlays slightly towards the camera
  vViewPos = p.xyz;
  vNormalV = normalize(mat3(mv) * normal);
  vNormalW = normalize(mat3(mm) * normal);
  vPosW = (mm * vec4(position, 1.0)).xyz;
  vUv = uv;
  vColor = vec3(1.0);
  #ifdef USE_COLOR
    vColor = color;
  #endif
  #ifdef USE_INSTANCING_COLOR
    vColor *= instanceColor;
  #endif
  #ifdef HAS_WINDOW
    vWindow = window;
  #else
    vWindow = 0.0;
  #endif
  gl_Position = projectionMatrix * p;
  #include <logdepthbuf_vertex>
}`;

const FRAG = /* glsl */`
precision highp float;
#include <common>
#include <logdepthbuf_pars_fragment>
${ATMO_COMMON}
${ATMO_LOOKUP}
${SURFACE_LIGHTING}
uniform vec3 uColor;
uniform float uRough;
uniform float uMetal;
uniform vec3 uEmissive;
uniform vec3 uNightEmissive;
uniform float uWindowLights;
uniform vec3 uWindowTint;
uniform sampler2D uMap;
uniform float uHasMap;
uniform float uOpacity;
uniform mat3 uViewToWorld;
uniform vec3 uLightPos[16];
uniform vec3 uLightCol[16];
uniform int uLightCount;
varying vec3 vViewPos;
varying vec3 vNormalV;
varying vec3 vPosW;
varying vec3 vNormalW;
varying vec2 vUv;
varying vec3 vColor;
varying float vWindow;
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
void main() {
  #include <logdepthbuf_fragment>
  vec3 albedo = uColor * vColor;
  float alpha = uOpacity;
  if (uHasMap > 0.5) { vec4 t = texture2D(uMap, vUv); albedo *= t.rgb; alpha *= t.a; }
  if (alpha < 0.02) discard;
  vec3 n = normalize(vNormalW);
  if (!gl_FrontFacing) n = -n;
  vec3 pa = toAtmo(vPosW);
  vec3 up = normalize(pa);
  vec3 V = normalize(uViewToWorld * -vViewPos);
  vec3 E = directIrradiance(pa, n);
  vec3 col = albedo * (1.0 - uMetal * 0.6) / PI * (E + skyIrradiance(pa, n));
  // sun specular (GGX)
  vec3 H = normalize(V + uSunDir);
  float a2 = pow(max(uRough, 0.04), 4.0);
  float nh = max(dot(n, H), 0.0);
  float D = a2 / (PI * pow(nh * nh * (a2 - 1.0) + 1.0, 2.0));
  float F = mix(0.04, 0.6, uMetal) + (1.0 - mix(0.04, 0.6, uMetal)) * pow(1.0 - max(dot(V, H), 0.0), 5.0);
  col += sunTransmittance(pa, uSunDir) * uSunI * D * F * max(dot(n, uSunDir), 0.0) * 0.25 * mix(vec3(1.0), albedo, uMetal);
  // environment reflection approximation
  col += skyIrradiance(pa, reflect(-V, n)) * F * 0.15 * (1.0 - uRough);
  // local point lights (view space)
  vec3 nv = normalize(vNormalV);
  if (!gl_FrontFacing) nv = -nv;
  for (int i = 0; i < 16; i++) {
    if (i >= uLightCount) break;
    vec3 L = uLightPos[i] - vViewPos;
    float d2 = dot(L, L);
    vec3 l = L * inversesqrt(d2);
    col += albedo / PI * uLightCol[i] * max(dot(nv, l), 0.0) / (1.0 + d2);
  }
  float night = smoothstep(0.06, -0.10, dot(up, uSunDir));
  col += uEmissive + uNightEmissive * night;
  // lit windows (procedural per-floor pattern on facades flagged with the 'window' attribute)
  if (uWindowLights > 0.0 && vWindow > 0.5) {
    vec2 cell = floor(vUv * vec2(1.0, 1.0));
    vec2 f = fract(vUv);
    float frame = step(0.18, f.x) * step(f.x, 0.82) * step(0.25, f.y) * step(f.y, 0.8);
    float on = step(0.42, hash12(cell + floor(vPosW.xy * 0.01)));
    vec3 warm = mix(uWindowTint, vec3(0.85, 0.9, 1.0), step(0.85, hash12(cell + 7.1)));
    col = mix(col, col * 0.4 + warm * uWindowLights * on * night * 0.03, frame * 0.9);
  }
  gl_FragColor = vec4(col, alpha);
}`;

export function litMaterial({ color = 0xffffff, rough = 0.6, metal = 0, emissive = 0x000000, nightEmissive = 0x000000, map = null, opacity = 1, transparent = false, side = THREE.FrontSide, windows = 0, vertexColors = false, emissiveIntensity = 1, nightIntensity = 1, bias = 0, windowColor = null } = {}) {
  const c = new THREE.Color(color);
  const m = new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: FRAG, side, transparent, vertexColors,
    defines: windows ? { HAS_WINDOW: 1 } : {},
    uniforms: {
      ...terrainShared, ...localLights,
      uColor: { value: new THREE.Vector3(c.r, c.g, c.b) }, uRough: { value: rough }, uMetal: { value: metal },
      uEmissive: { value: new THREE.Vector3().setFromColor(new THREE.Color(emissive)).multiplyScalar(emissiveIntensity) },
      uNightEmissive: { value: new THREE.Vector3().setFromColor(new THREE.Color(nightEmissive)).multiplyScalar(nightIntensity) },
      uWindowLights: { value: windows }, uMap: { value: map }, uHasMap: { value: map ? 1 : 0 }, uOpacity: { value: opacity },
      uViewToWorld: viewToWorld, uBias: { value: bias },
      uWindowTint: { value: new THREE.Vector3(...(windowColor || [1, 0.72, 0.38])) },
    },
  });
  return m;
}
export const viewToWorld = { value: new THREE.Matrix3() };
