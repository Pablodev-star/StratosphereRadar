// Volumetric clouds, rain shafts, lightning illumination and aurora, ray marched at reduced
// resolution with temporal reprojection. Cloud fraction comes from the real 3D GFS field (cloud
// cover on 21 pressure levels), convective towers/anvils from GFS convective cloud base/top/CAPE,
// precipitation from GFS precipitation rate, local layers from METAR, aurora from NOAA OVATION.
import * as THREE from 'three';
import { FullscreenPass } from '../render/fullscreen.js';
import { ATMO_COMMON, ATMO_LOOKUP } from '../render/atmosphereGLSL.js';
import { SURFACE_LIGHTING } from '../globe/terrainMaterial.js';
import { DEPTH_GLSL } from '../render/pipeline.js';

export const LARGE_PERIOD = 240000.0, SHAPE_PERIOD = 26000.0, DETAIL_PERIOD = 2100.0, AURORA_PERIOD = 600000.0;

const MARCH_FRAG = /* glsl */`
precision highp float;
precision highp sampler3D;
precision highp sampler2DArray;
${ATMO_COMMON}
${ATMO_LOOKUP}
${SURFACE_LIGHTING}
${DEPTH_GLSL}
uniform sampler2D uDepth;
uniform vec2 uDepthTexel;
uniform vec3 uCamPos;
uniform sampler3D uShape, uDetail;
uniform vec3 uShapeOff, uDetailOff, uRainOff, uLargeOff;
uniform sampler3D uCovA, uCovB;
uniform sampler2DArray uWxA, uWxB;
uniform float uTL, uHasWx;
uniform vec2 uGridN;
uniform float uTime;
uniform int uSteps;
uniform float uStepK;
uniform float uPixAngle;
uniform int uFrame;
uniform float uDetailOn;
uniform float uCloudsOn, uRainOn;
uniform vec4 uFlash[8];
uniform vec3 uCityGlow; // upward radiance of the lit city below (light pollution on cloud bases)
uniform int uFlashCount;
uniform vec4 uStation;      // xyz unit dir, w = 1 + station elevation (0 = off)
uniform vec4 uMetar[6];     // base m, top m, cover, cb
uniform int uMetarCount;
uniform sampler2D uAurora;
uniform float uAuroraOn, uAuroraGain, uKp;
uniform vec3 uMagPole, uMagE, uMagN;
uniform vec3 uAuroraOff;
in vec2 vUv;
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oInfo;

const float H_BOT = 30.0, H_TOP = 16500.0;
float remap(float v, float a, float b, float c, float d) { return c + (v - a) / (b - a) * (d - c); }
float hg(float c, float g) { float g2 = g * g; return (1.0 - g2) / (4.0 * ATM_PI * pow(1.0 + g2 - 2.0 * g * c, 1.5)); }

vec2 gridUV(vec3 dir) {
  float lat = degrees(asin(clamp(dir.z, -1.0, 1.0)));
  float lon = degrees(atan(dir.y, dir.x));
  return vec2(lon / 360.0 + 0.5 / uGridN.x, ((90.0 - lat) / 180.0 * (uGridN.y - 1.0) + 0.5) / uGridN.y);
}
float levelW(float h) {
  float p = 1013.25 * pow(max(1.0 - h / 44330.8, 0.02), 5.2559);
  float idx = p >= 900.0 ? (1000.0 - p) / 25.0 : 4.0 + (900.0 - p) / 50.0;
  return (clamp(idx, 0.0, 20.0) + 0.5) / 21.0;
}
float cov3(vec2 uv, float h) {
  vec3 c = vec3(uv, levelW(h));
  return mix(texture(uCovA, c).r, texture(uCovB, c).r, uTL);
}
vec4 wx(vec2 uv, float layer) { return mix(texture(uWxA, vec3(uv, layer)), texture(uWxB, vec3(uv, layer)), uTL); }

struct Sample { float sigma; float rain; float cb; };

// cloud coverage at a point from GFS 3D field + convective towers + local METAR layers
float coverage(vec2 uv, float h, vec3 dir, out float convF) {
  float c = cov3(uv, h);
  convF = 0.0;
  vec4 l0 = wx(uv, 0.0), l1 = wx(uv, 1.0);
  float cc = l0.a, cbase = l1.x, ctop = l1.y, cape = l1.z;
  if (cc > 0.02 && ctop > cbase + 300.0 && cbase > 0.0) {
    float hf = (h - cbase) / (ctop - cbase);
    float tower = smoothstep(0.0, 0.04, hf) * (1.0 - smoothstep(0.92, 1.0, hf));
    float anvil = smoothstep(0.78, 0.94, hf) * (1.0 - smoothstep(0.98, 1.03, hf)) * smoothstep(600.0, 2500.0, cape);
    float conv = clamp(cc * 1.4, 0.0, 1.0) * tower * 0.85 + anvil * clamp(cc * 2.5, 0.0, 0.9);
    convF = conv;
    c = max(c, conv);
  }
  if (uStation.w > 0.5) {
    float d = acos(clamp(dot(dir, uStation.xyz), -1.0, 1.0)) * ATM_RG;
    float w = (1.0 - smoothstep(18000.0, 35000.0, d)) * (1.0 - smoothstep(3800.0, 5000.0, h - (uStation.w - 1.0)));
    if (w > 0.0) {
      float lc = 0.0;
      for (int i = 0; i < 6; i++) {
        if (i >= uMetarCount) break;
        vec4 m = uMetar[i];
        lc = max(lc, m.z * smoothstep(m.x - 60.0, m.x + 60.0, h) * (1.0 - smoothstep(m.y - 120.0, m.y, h)));
      }
      c = mix(c, max(lc, c * 0.35), w);
    }
  }
  return c;
}

float density(vec3 rel, float h, vec3 dir, vec2 uv, bool detail, float far, out float convF, out float cOut) {
  float c = coverage(uv, h, dir, convF);
  cOut = 0.0;
  if (c < 0.015) return 0.0;
  // large-scale texture breaks up the model grid (no new cloud where the model has none)
  float lf = texture(uShape, (rel + uLargeOff) / LARGE_P).r;
  c = clamp(c + (lf - 0.45) * 0.5 * smoothstep(0.03, 0.25, c), 0.0, 1.0);
  cOut = c;
  if (far > 0.999) return c;
  vec4 s = texture(uShape, (rel + uShapeOff) / SHAPE_P);
  float wf = s.g * 0.625 + s.b * 0.25 + s.a * 0.125;
  float base = remap(s.r, wf - 1.0, 1.0, 0.0, 1.0);
  float d = clamp(remap(base, 1.0 - c * 1.12, 1.0, 0.0, 1.0), 0.0, 1.0);
  d *= mix(1.0, 1.6, convF);
  if (detail && d > 0.0) {
    vec3 dn = texture(uDetail, (rel + uDetailOff) / DETAIL_P).rgb;
    float df = dn.r * 0.625 + dn.g * 0.25 + dn.b * 0.125;
    float ice = smoothstep(5500.0, 8500.0, h);
    d = clamp(remap(d, mix(0.32, 0.55, ice) * df, 1.0, 0.0, 1.0), 0.0, 1.0);
  }
  return d;
}
float extinction(float h) { return mix(0.05, 0.0045, smoothstep(5500.0, 9500.0, h)); }

// rain: falls from the cloud base to the ground where GFS precipitates, masked by the cloud above
float rainSigma(vec3 rel, float h, vec2 uv) {
  vec4 l2 = wx(uv, 2.0);
  float pr = l2.x;
  if (pr < 0.08) return 0.0;
  vec4 l5 = wx(uv, 5.0), l1 = wx(uv, 1.0);
  float top = l2.y > 0.5 * pr && l1.x > 0.0 ? l1.x : (l5.x > 0.0 ? l5.x : 1800.0);
  top = clamp(top, 300.0, 4500.0);
  if (h > top) return 0.0;
  float above = cov3(uv, top + 350.0);
  vec4 s = texture(uShape, (rel + uRainOff) / (SHAPE_P * 0.6) * vec3(1.0));
  float mask = smoothstep(0.35, 0.75, s.r * 0.6 + above * 0.6);
  float fade = smoothstep(top, top - 400.0, h);
  return 0.00028 * pow(pr, 0.63) * mask * fade * (0.7 + 0.6 * s.g);
}

vec3 lightning(vec3 rel) {
  vec3 L = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    if (i >= uFlashCount) break;
    vec3 d = uFlash[i].xyz - rel;
    float r2 = dot(d, d);
    L += uFlash[i].w * vec3(0.75, 0.8, 1.0) * exp(-sqrt(r2) / 2200.0) / (1.0 + r2 * 4e-7);
  }
  return L;
}

// organic cloud-field edges: warp the model-grid lookup by ~1 cell with large-scale noise
vec2 warpUV(vec2 uv, vec3 rel) {
  vec4 n = texture(uShape, (rel + uLargeOff) / LARGE_P);
  vec4 m = texture(uShape, (rel + uLargeOff) / LARGE_P * 3.0 + 0.37);
  vec2 w = (n.gb - 0.5) * 2.2 + (m.gb - 0.5) * 0.9;
  return uv + w / uGridN;
}
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }

// ---------------------------------------------------------------- aurora
float n3(vec3 p) { return texture(uShape, p).r; }
vec3 aurora(vec3 roW, vec3 rd, float tMax, float camH, out float aDist) {
  aDist = 6e4;
  vec3 ro = toAtmo(roW);
  vec2 outer = raySphere(ro, rd, ATM_RG + 330000.0);
  vec2 inner = raySphere(ro, rd, ATM_RG + 92000.0);
  if (outer.y <= 0.0) return vec3(0.0);
  float t0 = max(outer.x, 0.0), t1 = min(outer.y, tMax);
  if (camH > 92000.0) { if (inner.x > 0.0) t1 = min(t1, inner.x); }
  else t0 = max(t0, inner.y);
  if (t1 <= t0) return vec3(0.0);
  const int N = 40;
  float dt = (t1 - t0) / float(N);
  vec3 acc = vec3(0.0); float wsum = 0.0, dsum = 0.0;
  float j = ign(gl_FragCoord.xy + float(uFrame % 16) * 5.588);
  float kp = clamp(uKp / 9.0, 0.0, 1.0);
  for (int i = 0; i < N; i++) {
    float t = t0 + (float(i) + j) * dt;
    vec3 pw = roW + rd * t;
    vec3 dir = normalize(pw);
    float h = length(toAtmo(pw)) - ATM_RG;
    float lat = degrees(asin(dir.z)), lon = degrees(atan(dir.y, dir.x));
    float I = texture(uAurora, vec2(lon / 360.0 + 0.5, 0.5 + lat / 180.0)).r;
    if (I < 0.02) continue;
    // geomagnetic coordinates (dipole)
    float mlat = asin(clamp(dot(dir, uMagPole), -1.0, 1.0));
    float mlon = atan(dot(dir, uMagE), dot(dir, uMagN));
    float x = mlon * 6371.0, y = mlat * 6371.0; // km
    float wave = (n3(vec3(x / 900.0, uTime * 0.0015, 0.3)) - 0.5) * 90.0 + (n3(vec3(x / 120.0, uTime * 0.006, 0.7)) - 0.5) * 22.0;
    float yy = y + wave;
    float arcs = 0.0;
    for (int k = 0; k < 3; k++) {
      float sp = 70.0 + float(k) * 45.0;
      float f = fract(yy / sp + float(k) * 0.37) - 0.5;
      arcs += exp(-pow(f * sp / (2.5 + float(k) * 2.0), 2.0)) * (1.0 - float(k) * 0.25);
    }
    float rays = pow(n3(vec3(x / 7.0, y / 40.0, uTime * 0.02)), 2.5) * 1.6 + 0.25;
    float green = smoothstep(92000.0, 106000.0, h) * exp(-max(h - 108000.0, 0.0) / 38000.0);
    float red = smoothstep(150000.0, 230000.0, h) * exp(-max(h - 240000.0, 0.0) / 70000.0) * (0.25 + 0.9 * kp);
    float blue = smoothstep(90000.0, 96000.0, h) * (1.0 - smoothstep(96000.0, 104000.0, h)) * kp;
    vec3 e = vec3(0.12, 1.0, 0.36) * green + vec3(1.0, 0.06, 0.1) * red * 0.5 + vec3(0.5, 0.15, 1.0) * blue * 0.6;
    float w = I * arcs * rays;
    acc += e * w * dt;
    wsum += w; dsum += w * t;
  }
  if (wsum > 0.0) aDist = dsum / wsum / 1000.0;
  return acc * uAuroraGain;
}

void main() {
  vec3 vdir = viewDirVS(vUv);
  vec3 rdW = normalize(mat3(uCamToWorld) * vdir);
  // conservative scene distance: nearest of a 2x2 footprint in the full-res depth buffer
  float sd = 1e30;
  for (int k = 0; k < 4; k++) {
    vec2 o = (vec2(k & 1, k >> 1) - 0.5) * uDepthTexel;
    sd = min(sd, depthToDistance(texture(uDepth, vUv + o).r, vUv + o, vdir));
  }
  vec3 ro = toAtmo(uCamPos);
  vec3 rd = normalize(toAtmo(rdW));
  float camR = length(ro), camH = camR - ATM_RG;

  vec3 col = vec3(0.0); float T = 1.0; float dW = 0.0, dWs = 0.0;
  if (uCloudsOn > 0.5 && uHasWx > 0.5) {
    vec2 outer = raySphere(ro, rd, ATM_RG + H_TOP);
    vec2 inner = raySphere(ro, rd, ATM_RG + H_BOT);
    float t0 = 0.0, t1 = 0.0;
    if (outer.y > 0.0) {
      t0 = max(outer.x, 0.0); t1 = outer.y;
      if (inner.x > 0.0) t1 = min(t1, inner.x);
      else if (camH < H_BOT && inner.y > 0.0) t0 = max(t0, inner.y);
      t1 = min(t1, min(sd, 6.0e5 + max(camH, 0.0) * 4.0));
    }
    if (t1 > t0) {
      float seg = t1 - t0;
      float baseStep = camH > H_TOP ? max(seg / float(uSteps), 18.0) : 18.0;
      float jit = ign(gl_FragCoord.xy + float(uFrame % 16) * 5.588);
      // per-pixel, per-frame jitter of the whole step schedule (not only the first sample):
      // turns step banding into noise that the temporal resolve averages out
      float t = t0 + jit * max(baseStep, camH < 20000.0 ? 40.0 : 18.0);
      float cosS = dot(rdW, uSunDir), cosM = dot(rdW, uMoonDir);
      float ph0 = mix(hg(cosS, 0.78), hg(cosS, -0.28), 0.32);
      float ph1 = mix(hg(cosS, 0.39), hg(cosS, -0.14), 0.32);
      float ph2 = mix(hg(cosS, 0.2), hg(cosS, -0.07), 0.32);
      float phM = hg(cosM, 0.6);
      bool detail = uDetailOn > 0.5 && camH < 60000.0;
      int empty = 0;
      for (int i = 0; i < 220; i++) {
        if (i >= uSteps * 2 || t >= t1 || T < 0.012) break;
        float ds = max(baseStep, (t - t0) * uStepK + (camH < 20000.0 ? 22.0 : 0.0));
        ds = min(ds, 4000.0);
        float tt = t + ds * 0.5;
        vec3 rel = rdW * tt;
        vec3 pw = uCamPos + rel;
        vec3 pa = toAtmo(pw);
        float h = length(pa) - ATM_RG;
        vec3 dir = normalize(pw);
        vec2 uv = warpUV(gridUV(dir), rel);
        float convF, cv;
        float far = smoothstep(500.0, 4000.0, max(ds, tt * uPixAngle * 2.0));
        float d = density(rel, h, dir, uv, detail && far < 0.5, far, convF, cv);
        float rs = uRainOn > 0.5 && h < 4600.0 ? rainSigma(rel, h, uv) : 0.0;
        if (d <= 0.0 && (cv <= 0.0 || far < 0.01) && rs <= 0.0) { empty++; t += ds * (empty > 2 ? 2.0 : 1.0); continue; }
        empty = 0;
        // far away a step spans many cloud cells: use sub-pixel coverage (opacity ~ cloud fraction)
        float sigFar = -log(1.0 - 0.96 * cv) / mix(1400.0, 4500.0, smoothstep(5500.0, 9500.0, h)) * mix(1.0, 2.0, convF);
        float sig = mix(d * extinction(h) * mix(1.0, 1.4, convF), sigFar, far) + rs;
        d = mix(d, cv * 0.6, far);
        vec3 up = dir;
        // light: atmosphere transmittance to the sun + self shadowing (cone march)
        vec3 sunT = sunTransmittance(pa, uSunDir);
        float od = 0.0;
        if (far > 0.5) od = cv * 2.5;
        else if (dot(sunT, vec3(1.0)) > 1e-4 && d > 0.0) {
          float ls = 60.0;
          for (int k = 0; k < 5; k++) {
            vec3 lr = rel + uSunDir * ls;
            vec3 lpw = uCamPos + lr; vec3 ldir = normalize(lpw);
            float lh = length(toAtmo(lpw)) - ATM_RG;
            float lc, lcv;
            od += density(lr, lh, ldir, gridUV(ldir), false, 0.0, lc, lcv) * extinction(lh) * ls * 0.9;
            ls *= 2.15;
          }
        }
        float beer = exp(-od) * 1.0 + exp(-od * 0.25) * 0.5 * ph1 / max(ph0, 1e-4) + exp(-od * 0.0625) * 0.25 * ph2 / max(ph0, 1e-4);
        float powder = 1.0 - 0.55 * exp(-d * 6.0);
        vec3 Ls = uSunI * sunT * ph0 * beer * powder;
        // moon
        vec3 Lm = uMoonI * vec3(0.9, 0.95, 1.0) * phM * exp(-od) * smoothstep(-0.02, 0.05, dot(up, uMoonDir));
        // ambient sky (stronger near cloud tops) + ground bounce
        float hTop = clamp((h - 300.0) / 2500.0, 0.0, 1.0);
        vec3 amb = skyIrradiance(pa, up) / ATM_PI * mix(0.45, 1.0, hTop) + skyIrradiance(pa, -up) / ATM_PI * 0.15
                 + uCityGlow * (1.0 - 0.7 * hTop) * exp(-length(rel) / 45000.0);
        vec3 S = (Ls + Lm) + amb * 0.85 + lightning(rel) * d;
        vec3 Sr = (uSunI * sunT * 0.08 + amb * 0.9) * 0.9;
        vec3 Sc = sig > rs ? S * (sig - rs) / sig + Sr * rs / sig : Sr;
        float st = exp(-sig * ds);
        col += T * Sc * (1.0 - st);
        dW += T * (1.0 - st) * tt; dWs += T * (1.0 - st);
        T *= st;
        t += ds;
      }
    }
  }
  float aDist;
  vec3 au = uAuroraOn > 0.5 ? aurora(uCamPos, rdW, sd, camH, aDist) : vec3(0.0);
  if (camH > 92000.0) col += au; else col += au * T;
  float cd = dWs > 1e-4 ? dW / dWs / 1000.0 : (dot(au, vec3(1.0)) > 0.0 ? aDist : 6e4);
  oColor = vec4(col, 1.0 - T);
  oInfo = vec4(cd, min(sd / 1000.0, 6e4), 0.0, 1.0);
}
`;

// temporal accumulation with reprojection + neighbourhood clamp
const RESOLVE_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uCur, uCurInfo, uHist, uHistInfo;
uniform vec2 uTexel;
uniform mat4 uInvProj, uCamToWorld, uPrevViewProj;
uniform vec3 uCamDelta; // current camera - previous camera (world)
uniform float uBlend;
in vec2 vUv;
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oInfo;
void main() {
  vec4 c = texture(uCur, vUv);
  vec4 info = texture(uCurInfo, vUv);
  vec4 mn = c, mx = c;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec4 s = texture(uCur, vUv + vec2(x, y) * uTexel);
    mn = min(mn, s); mx = max(mx, s);
  }
  vec4 p = uInvProj * vec4(vUv * 2.0 - 1.0, 0.5, 1.0);
  vec3 rd = normalize(mat3(uCamToWorld) * normalize(p.xyz / p.w));
  float dist = info.r * 1000.0;
  vec3 prevRel = rd * min(dist, 5e7) + uCamDelta;
  vec4 clip = uPrevViewProj * vec4(prevRel, 1.0);
  vec2 puv = clip.xy / clip.w * 0.5 + 0.5;
  float w = uBlend;
  if (clip.w <= 0.0 || any(lessThan(puv, vec2(0.0))) || any(greaterThan(puv, vec2(1.0)))) w = 0.0;
  vec4 h = texture(uHist, puv);
  h = clamp(h, mn - 0.02 * mx, mx + 0.02 * mx);
  oColor = mix(c, h, w);
  oInfo = info;
}
`;

function mrt(w, h) {
  const t = new THREE.WebGLRenderTarget(w, h, { count: 2, type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  t.textures[1].minFilter = t.textures[1].magFilter = THREE.NearestFilter;
  return t;
}

export class CloudRenderer {
  constructor(renderer, pipeline, noise, quality) {
    this.r = renderer; this.pipeline = pipeline;
    this.enabled = true;
    this.quality = quality;
    this.scale = quality === 0 ? 0.34 : 0.5;
    const defines = { SHAPE_P: SHAPE_PERIOD.toFixed(1), DETAIL_P: DETAIL_PERIOD.toFixed(1), LARGE_P: LARGE_PERIOD.toFixed(1) };
    this.march = new FullscreenPass(MARCH_FRAG, {
      ...pipeline.atmoUniforms,
      uDepth: { value: null }, uDepthTexel: { value: new THREE.Vector2() },
      uInvProj: { value: new THREE.Matrix4() }, uCamToWorld: { value: new THREE.Matrix4() }, uLogFC: { value: 0 }, uDepthMode: { value: pipeline.depthMode },
      uCamPos: { value: new THREE.Vector3() },
      uSunDir: { value: new THREE.Vector3() }, uSunI: { value: 20 }, uMoonDir: { value: new THREE.Vector3() }, uMoonI: { value: 0 }, uCityGlow: { value: new THREE.Vector3() },
      uShape: { value: noise.shape }, uDetail: { value: noise.detail },
      uShapeOff: { value: new THREE.Vector3() }, uLargeOff: { value: new THREE.Vector3() }, uDetailOff: { value: new THREE.Vector3() }, uRainOff: { value: new THREE.Vector3() },
      uCovA: { value: null }, uCovB: { value: null }, uWxA: { value: null }, uWxB: { value: null },
      uTL: { value: 0 }, uHasWx: { value: 0 }, uGridN: { value: new THREE.Vector2(720, 361) },
      uTime: { value: 0 }, uSteps: { value: [36, 64, 90, 128][quality] }, uPixAngle: { value: 0.002 }, uStepK: { value: [0.09, 0.05, 0.035, 0.025][quality] }, uFrame: { value: 0 },
      uDetailOn: { value: quality >= 1 ? 1 : 0 }, uCloudsOn: { value: 1 }, uRainOn: { value: 1 },
      uFlash: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) }, uFlashCount: { value: 0 },
      uStation: { value: new THREE.Vector4() }, uMetar: { value: Array.from({ length: 6 }, () => new THREE.Vector4()) }, uMetarCount: { value: 0 },
      uAurora: { value: null }, uAuroraOn: { value: 0 }, uAuroraGain: { value: 2.5e-8 }, uKp: { value: 2 },
      uMagPole: { value: new THREE.Vector3(0, 0, 1) }, uMagE: { value: new THREE.Vector3(0, 1, 0) }, uMagN: { value: new THREE.Vector3(1, 0, 0) },
      uAuroraOff: { value: new THREE.Vector3() },
    }, defines);
    this.resolve = new FullscreenPass(RESOLVE_FRAG, {
      uCur: { value: null }, uCurInfo: { value: null }, uHist: { value: null }, uHistInfo: { value: null }, uTexel: { value: new THREE.Vector2() },
      uInvProj: { value: new THREE.Matrix4() }, uCamToWorld: { value: new THREE.Matrix4() }, uPrevViewProj: { value: new THREE.Matrix4() },
      uCamDelta: { value: new THREE.Vector3() }, uBlend: { value: 0.0 },
    });
    this.prevCam = new THREE.Vector3(); this.prevViewProj = new THREE.Matrix4(); this.hasPrev = false;
    this.idx = 0;
  }
  get uniforms() { return this.march.uniforms; }
  setQuality(q) {
    this.quality = q;
    const u = this.march.uniforms;
    u.uSteps.value = [36, 64, 90, 128][q]; u.uStepK.value = [0.09, 0.05, 0.035, 0.025][q]; u.uDetailOn.value = q >= 1 ? 1 : 0;
    const scale = q === 0 ? 0.34 : 0.5;
    if (scale !== this.scale && this.fullW) { this.scale = scale; this.setSize(this.fullW, this.fullH); }
  }
  setSize(W, H) {
    this.width = Math.max(1, Math.round(W * this.scale)); this.height = Math.max(1, Math.round(H * this.scale));
    this.cur?.dispose(); this.hist?.forEach(t => t.dispose());
    this.cur = mrt(this.width, this.height);
    this.hist = [mrt(this.width, this.height), mrt(this.width, this.height)];
    this.hasPrev = false;
    this.fullW = W; this.fullH = H;
  }
  get colorTexture() { return this.hist[this.idx].textures[0]; }
  get infoTexture() { return this.hist[this.idx].textures[1]; }
  render(r, camera, frame, pipeline) {
    const u = this.march.uniforms;
    u.uDepth.value = pipeline.sceneRT.depthTexture;
    u.uDepthTexel.value.set(1 / this.fullW, 1 / this.fullH);
    u.uInvProj.value.copy(camera.projectionMatrixInverse);
    u.uCamToWorld.value.copy(camera.matrixWorld);
    u.uLogFC.value = 2.0 / (Math.log(camera.far + 1.0) / Math.LN2);
    u.uCamPos.value.copy(camera.position);
    u.uSunDir.value.copy(frame.sunDir); u.uSunI.value = frame.sunI;
    u.uMoonDir.value.copy(frame.moonDir); u.uMoonI.value = frame.moonI;
    u.uTime.value = frame.time;
    u.uPixAngle.value = 2 * Math.tan(camera.fov * Math.PI / 360) / this.height;
    u.uFrame.value = (u.uFrame.value + 1) % 1024;
    this.march.render(r, this.cur);
    // temporal resolve
    const ru = this.resolve.uniforms;
    const next = 1 - this.idx;
    ru.uCur.value = this.cur.textures[0]; ru.uCurInfo.value = this.cur.textures[1];
    ru.uHist.value = this.hist[this.idx].textures[0];
    ru.uTexel.value.set(1 / this.width, 1 / this.height);
    ru.uInvProj.value.copy(camera.projectionMatrixInverse);
    ru.uCamToWorld.value.copy(camera.matrixWorld);
    ru.uPrevViewProj.value.copy(this.prevViewProj);
    ru.uCamDelta.value.subVectors(camera.position, this.prevCam);
    ru.uBlend.value = this.hasPrev ? (this.quality === 0 ? 0.7 : 0.82) : 0;
    this.resolve.render(r, this.hist[next]);
    this.idx = next;
    // previous view-projection relative to the camera position (rotation only + projection)
    const rot = new THREE.Matrix4().extractRotation(camera.matrixWorldInverse);
    this.prevViewProj.multiplyMatrices(camera.projectionMatrix, rot);
    this.prevCam.copy(camera.position); this.hasPrev = true;
  }
}
