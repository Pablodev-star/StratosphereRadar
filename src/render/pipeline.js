// HDR render pipeline: scene -> volumetric clouds/aurora (half res) -> atmosphere composite
// -> physically based bloom -> automatic exposure -> ACES tone mapping.
import * as THREE from 'three';
import { FullscreenPass } from './fullscreen.js';
import { ATMO_COMMON, ATMO_LOOKUP, TRANSMITTANCE_FRAG, MS_FRAG } from './atmosphereGLSL.js';

export const DEPTH_GLSL = /* glsl */`
uniform mat4 uInvProj;
uniform mat4 uCamToWorld;
uniform float uLogFC;
uniform int uDepthMode; // 0 standard, 1 reversed, 2 logarithmic
vec3 viewDirVS(vec2 uv) {
  vec4 p = uInvProj * vec4(uv * 2.0 - 1.0, uDepthMode == 1 ? 0.5 : 0.0, 1.0);
  return normalize(p.xyz / p.w);
}
// distance from the camera along the view ray, 1e30 for sky
float depthToDistance(float d, vec2 uv, vec3 vdir) {
  if (uDepthMode == 1) {
    if (d <= 0.0) return 1e30;
    vec4 p = uInvProj * vec4(uv * 2.0 - 1.0, d, 1.0);
    float dist = length(p.xyz / p.w);
    return dist > 1e10 ? 1e30 : dist;
  } else if (uDepthMode == 2) {
    if (d >= 1.0) return 1e30;
    float w = exp2(d / (uLogFC * 0.5)) - 1.0;
    float dist = w / max(-vdir.z, 1e-6);
    return dist > 1e10 ? 1e30 : dist;
  }
  if (d >= 1.0) return 1e30;
  vec4 p = uInvProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  float dist = length(p.xyz / p.w);
  return dist > 1e10 ? 1e30 : dist;
}
`;

const COMPOSITE_FRAG = /* glsl */`
precision highp float;
precision highp sampler2D;
${ATMO_COMMON}
${ATMO_LOOKUP}
${DEPTH_GLSL}
uniform sampler2D uScene;
uniform sampler2D uDepth;
uniform sampler2D uClouds;
uniform sampler2D uCloudInfo;
uniform vec3 uCamPos;
uniform vec3 uSunDir;
uniform float uSunI;
uniform vec3 uMoonDir;
uniform float uMoonI;
uniform float uFogBeta;     // extra ground haze/fog extinction (1/m) from real visibility
uniform float uFogScale;    // fog scale height (m)
uniform vec2 uCloudTexel;
uniform float uCloudsOn;
in vec2 vUv;
out vec4 fragColor;

void integrate(vec3 ro, vec3 rd, float t0, float t1, float tSplit, vec3 lightDir, float lightI,
               inout vec3 L, inout vec3 T, inout vec3 LA, inout vec3 TA, bool moon) {
  const int N = 28;
  float cosT = dot(rd, lightDir);
  float pR = phaseRayleigh(cosT), pM = phaseMie(cosT, 0.8);
  float span = t1 - t0;
  float prevT = 0.0;
  bool split = false;
  for (int i = 0; i < N; i++) {
    float f = (float(i) + 1.0) / float(N);
    float tt = span * f * f;
    float dt = tt - prevT;
    float tm = t0 + prevT + dt * 0.5;
    prevT = tt;
    vec3 p = ro + rd * tm;
    float r = length(p);
    float h = r - ATM_RG;
    float fog = uFogBeta * exp(-max(h, 0.0) / uFogScale);
    vec3 ext = atmExtinction(h) + vec3(fog);
    vec3 sR = BETA_R * densR(h);
    float sM = BETA_MS * densM(h) + fog * 0.9;
    vec3 sunT = sunTransmittance(p, lightDir);
    float mu = dot(p / r, lightDir);
    vec3 ms = msLookup(r, mu);
    vec3 S = lightI * (sunT * (sR * pR + sM * pM) + ms * (sR + sM));
    vec3 st = exp(-ext * dt);
    vec3 Sint = (S - S * st) / max(ext, vec3(1e-14));
    if (!split && t0 + tt > tSplit) {
      // record the state at the cloud distance (approximate inside the step)
      LA = L + T * Sint * clamp((tSplit - (t0 + tt - dt)) / max(dt, 1e-3), 0.0, 1.0);
      TA = T * exp(-ext * max(0.0, tSplit - (t0 + tt - dt)));
      split = true;
    }
    L += T * Sint;
    T *= st;
  }
  if (!split) { LA = L; TA = T; }
}

void main() {
  vec3 vdir = viewDirVS(vUv);
  vec3 rdW = normalize(mat3(uCamToWorld) * vdir);
  float d = texture(uDepth, vUv).r;
  float sceneDist = depthToDistance(d, vUv, vdir);
  vec3 scene = texture(uScene, vUv).rgb;

  // depth-aware upsample of half resolution clouds
  vec4 cloud = vec4(0.0); float cloudDist = 1e30;
  if (uCloudsOn > 0.5) {
    vec2 base = vUv / uCloudTexel - 0.5;
    vec2 f = fract(base);
    vec2 i0 = (floor(base) + 0.5) * uCloudTexel;
    float wsum = 0.0;
    float sd = min(sceneDist, 1e9);
    for (int k = 0; k < 4; k++) {
      vec2 o = vec2(k & 1, k >> 1);
      vec2 uv = i0 + o * uCloudTexel;
      vec4 info = texture(uCloudInfo, uv);
      float clip = min(info.g * 1000.0, 1e9);
      float w = ((o.x > 0.5) ? f.x : 1.0 - f.x) * ((o.y > 0.5) ? f.y : 1.0 - f.y);
      w *= 1.0 / (1e-3 + abs(clip - sd) / max(sd, 1.0));
      vec4 c = texture(uClouds, uv);
      cloud += c * w; wsum += w;
      cloudDist = min(cloudDist, info.r * 1000.0);
    }
    cloud /= max(wsum, 1e-6);
    if (cloud.a < 0.002 && dot(cloud.rgb, vec3(1.0)) < 1e-4) cloudDist = 1e30;
  }

  vec3 ro = toAtmo(uCamPos);
  vec3 rd = normalize(toAtmo(rdW));
  vec2 top = raySphere(ro, rd, ATM_RT);
  vec3 L = vec3(0.0), T = vec3(1.0), LA = vec3(0.0), TA = vec3(1.0);
  if (top.y > 0.0) {
    float t0 = max(top.x, 0.0);
    float t1 = top.y;
    vec2 g = raySphere(ro, rd, ATM_RG - 50.0);
    if (sceneDist > 1e20 && g.x > 0.0) t1 = min(t1, g.x);
    t1 = min(t1, sceneDist);
    if (t1 > t0) {
      integrate(ro, rd, t0, t1, cloudDist, uSunDir, uSunI, L, T, LA, TA, false);
      if (uMoonI > 0.0) {
        vec3 Lm = vec3(0.0), Tm = vec3(1.0), LAm = vec3(0.0), TAm = vec3(1.0);
        integrate(ro, rd, t0, t1, cloudDist, uMoonDir, uMoonI, Lm, Tm, LAm, TAm, true);
        L += Lm; LA += LAm;
      }
    }
  }
  vec3 col = LA + TA * cloud.rgb + (1.0 - cloud.a) * (L - LA + T * scene);
  col = clamp(col, vec3(0.0), vec3(6.0e4));
  if (any(isnan(col))) col = vec3(0.0);
  fragColor = vec4(col, 1.0);
}
`;

const DOWN_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uTex; uniform vec2 uTexel; uniform float uFirst;
in vec2 vUv; out vec4 fragColor;
vec3 s(vec2 o) { return texture(uTex, vUv + o * uTexel).rgb; }
void main() {
  vec3 a = s(vec2(-2, 2)), b = s(vec2(0, 2)), c = s(vec2(2, 2));
  vec3 d = s(vec2(-2, 0)), e = s(vec2(0, 0)), f = s(vec2(2, 0));
  vec3 g = s(vec2(-2, -2)), h = s(vec2(0, -2)), i = s(vec2(2, -2));
  vec3 j = s(vec2(-1, 1)), k = s(vec2(1, 1)), l = s(vec2(-1, -1)), m = s(vec2(1, -1));
  vec3 r = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  if (uFirst > 0.5) r = min(r, vec3(6.0e4));
  fragColor = vec4(r, 1.0);
}`;
const UP_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uTex; uniform sampler2D uPrev; uniform vec2 uTexel; uniform float uRadius;
in vec2 vUv; out vec4 fragColor;
void main() {
  vec2 o = uTexel * uRadius;
  vec3 r = texture(uTex, vUv).rgb * 4.0;
  r += (texture(uTex, vUv + vec2(-o.x, 0)).rgb + texture(uTex, vUv + vec2(o.x, 0)).rgb + texture(uTex, vUv + vec2(0, o.y)).rgb + texture(uTex, vUv + vec2(0, -o.y)).rgb) * 2.0;
  r += texture(uTex, vUv + o).rgb + texture(uTex, vUv - o).rgb + texture(uTex, vUv + vec2(o.x, -o.y)).rgb + texture(uTex, vUv + vec2(-o.x, o.y)).rgb;
  fragColor = vec4(r / 16.0 + texture(uPrev, vUv).rgb, 1.0);
}`;
const LUM_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uTex; in vec2 vUv; out vec4 fragColor;
void main() {
  // centre weighted log luminance
  vec3 c = texture(uTex, vUv).rgb;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  // ignore near-black space so the lit planet drives exposure; centre weighted
  vec2 q = vUv - 0.5;
  float w = (0.01 + smoothstep(2e-4, 4e-3, l)) * (1.0 - dot(q, q) * 1.5);
  fragColor = vec4(log2(max(l, 1e-6)) * w, w, 0.0, 1.0);
}`;
const ADAPT_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uLum; uniform sampler2D uPrev; uniform float uDt; uniform float uLevel; uniform float uReset;
uniform float uBias;
in vec2 vUv; out vec4 fragColor;
void main() {
  vec2 s = textureLod(uLum, vec2(0.5), uLevel).rg;
  float avg = s.x / max(s.y, 1e-6);
  float target = clamp(0.18 / exp2(avg) * exp2(uBias), 0.02, 400.0);
  float prev = texture(uPrev, vec2(0.5)).r;
  float e = uReset > 0.5 ? target : exp(mix(log(prev), log(target), 1.0 - exp(-uDt * 1.6)));
  fragColor = vec4(e, 0.0, 0.0, 1.0);
}`;
const FINAL_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uTex; uniform sampler2D uBloom; uniform sampler2D uExposure;
uniform float uBloomStrength; uniform float uManualExposure; uniform float uTime; uniform vec2 uRes;
in vec2 vUv; out vec4 fragColor;
vec3 RRTAndODTFit(vec3 v) { vec3 a = v * (v + 0.0245786) - 0.000090537; vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081; return a / b; }
vec3 aces(vec3 c) {
  const mat3 inM = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
  const mat3 outM = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
  return clamp(outM * RRTAndODTFit(inM * c), 0.0, 1.0);
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233)) + uTime) * 43758.5453); }
void main() {
  vec3 c = texture(uTex, vUv).rgb;
  vec3 b = texture(uBloom, vUv).rgb;
  c = mix(c, b, uBloomStrength);
  float e = uManualExposure > 0.0 ? uManualExposure : texture(uExposure, vec2(0.5)).r;
  c = aces(c * e);
  vec2 q = vUv - 0.5; c *= 1.0 - dot(q, q) * 0.25;
  c = pow(c, vec3(1.0 / 2.2));
  c += (hash(vUv * uRes) - 0.5) / 255.0;
  fragColor = vec4(c, 1.0);
}`;

function rt(w, h, opts = {}) {
  return new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, ...opts });
}

export class Pipeline {
  constructor(renderer, opts = {}) {
    this.r = renderer;
    this.depthMode = renderer.capabilities.reversedDepthBuffer ? 1 : renderer.capabilities.logarithmicDepthBuffer ? 2 : 0;
    this.quality = opts.quality ?? 1;
    this.bloomStrength = 0.035;
    this.manualExposure = 0;
    this.exposureBias = 0;
    this.cloudRenderer = null; // set later
    this.time = 0;

    // Atmosphere LUTs (computed once)
    this.transLUT = rt(256, 64, { type: THREE.FloatType });
    this.msLUT = rt(32, 32, { type: THREE.FloatType });
    const tp = new FullscreenPass(TRANSMITTANCE_FRAG);
    tp.render(renderer, this.transLUT);
    const mp = new FullscreenPass(MS_FRAG, { uTransLUT: { value: this.transLUT.texture } });
    mp.render(renderer, this.msLUT);
    tp.material.dispose(); mp.material.dispose();
    this.atmoUniforms = { uTransLUT: { value: this.transLUT.texture }, uMsLUT: { value: this.msLUT.texture } };

    this.composite = new FullscreenPass(COMPOSITE_FRAG, {
      ...this.atmoUniforms,
      uScene: { value: null }, uDepth: { value: null }, uClouds: { value: null }, uCloudInfo: { value: null },
      uInvProj: { value: new THREE.Matrix4() }, uCamToWorld: { value: new THREE.Matrix4() }, uLogFC: { value: 0 }, uDepthMode: { value: this.depthMode },
      uCamPos: { value: new THREE.Vector3() }, uSunDir: { value: new THREE.Vector3(1, 0, 0) }, uSunI: { value: 20 },
      uMoonDir: { value: new THREE.Vector3(0, 1, 0) }, uMoonI: { value: 0 },
      uFogBeta: { value: 2e-5 }, uFogScale: { value: 1200 }, uCloudTexel: { value: new THREE.Vector2() }, uCloudsOn: { value: 0 },
    });
    this.down = new FullscreenPass(DOWN_FRAG, { uTex: { value: null }, uTexel: { value: new THREE.Vector2() }, uFirst: { value: 0 } });
    this.up = new FullscreenPass(UP_FRAG, { uTex: { value: null }, uPrev: { value: null }, uTexel: { value: new THREE.Vector2() }, uRadius: { value: 1 } });
    this.lum = new FullscreenPass(LUM_FRAG, { uTex: { value: null } });
    this.adapt = new FullscreenPass(ADAPT_FRAG, { uLum: { value: null }, uPrev: { value: null }, uDt: { value: 0 }, uLevel: { value: 6 }, uReset: { value: 1 }, uBias: { value: 0 } });
    this.final = new FullscreenPass(FINAL_FRAG, {
      uTex: { value: null }, uBloom: { value: null }, uExposure: { value: null }, uBloomStrength: { value: 0.04 },
      uManualExposure: { value: 0 }, uTime: { value: 0 }, uRes: { value: new THREE.Vector2() },
    });
    this.lumRT = rt(128, 128, { type: THREE.FloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
    this.adaptRT = [rt(1, 1, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }), rt(1, 1, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter })];
    this.adaptIdx = 0;
    this.width = 0; this.height = 0;
  }

  setSize(w, h, pixelRatio) {
    const W = Math.max(1, Math.floor(w * pixelRatio)), H = Math.max(1, Math.floor(h * pixelRatio));
    if (W === this.width && H === this.height) return;
    this.width = W; this.height = H;
    this.sceneRT?.dispose(); this.compRT?.dispose(); this.bloomDown?.forEach(t => t.dispose()); this.bloomUp?.forEach(t => t.dispose());
    const depthTexture = new THREE.DepthTexture(W, H);
    depthTexture.type = this.depthMode === 1 ? THREE.FloatType : THREE.UnsignedIntType;
    depthTexture.minFilter = depthTexture.magFilter = THREE.NearestFilter;
    this.sceneRT = new THREE.WebGLRenderTarget(W, H, {
      type: THREE.HalfFloatType, depthBuffer: true, depthTexture, samples: this.quality >= 2 ? 4 : 0,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    });
    this.compRT = rt(W, H);
    this.bloomDown = []; this.bloomUp = [];
    let bw = W, bh = H;
    for (let i = 0; i < 6; i++) {
      bw = Math.max(1, bw >> 1); bh = Math.max(1, bh >> 1);
      this.bloomDown.push(rt(bw, bh)); this.bloomUp.push(rt(bw, bh));
    }
    this.cloudRenderer?.setSize(W, H);
    this.final.uniforms.uRes.value.set(W, H);
  }

  render(scene, camera, frame) {
    const r = this.r;
    this.time += frame.dt;
    // 1. opaque + emissive scene into HDR
    r.setRenderTarget(this.sceneRT);
    r.setClearColor(0x000000, 1);
    r.clear(true, true, true);
    r.render(scene, camera);

    const cu = this.composite.uniforms;
    cu.uInvProj.value.copy(camera.projectionMatrixInverse);
    cu.uCamToWorld.value.copy(camera.matrixWorld);
    cu.uLogFC.value = 2.0 / (Math.log(camera.far + 1.0) / Math.LN2);
    cu.uCamPos.value.copy(camera.position);
    cu.uSunDir.value.copy(frame.sunDir);
    cu.uMoonDir.value.copy(frame.moonDir);
    cu.uMoonI.value = frame.moonI ?? 0;
    cu.uSunI.value = frame.sunI ?? 20;
    cu.uFogBeta.value = frame.fogBeta ?? 2e-5;
    cu.uScene.value = this.sceneRT.texture;
    cu.uDepth.value = this.sceneRT.depthTexture;

    // 2. clouds & aurora (half resolution)
    if (this.cloudRenderer && this.cloudRenderer.enabled) {
      this.cloudRenderer.render(r, camera, frame, this);
      cu.uClouds.value = this.cloudRenderer.colorTexture;
      cu.uCloudInfo.value = this.cloudRenderer.infoTexture;
      cu.uCloudTexel.value.set(1 / this.cloudRenderer.width, 1 / this.cloudRenderer.height);
      cu.uCloudsOn.value = 1;
    } else cu.uCloudsOn.value = 0;

    // 3. atmosphere composite
    this.composite.render(r, this.compRT);

    // 4. bloom
    let src = this.compRT;
    for (let i = 0; i < this.bloomDown.length; i++) {
      const d = this.down.uniforms;
      d.uTex.value = src.texture; d.uTexel.value.set(1 / src.width, 1 / src.height); d.uFirst.value = i === 0 ? 1 : 0;
      this.down.render(r, this.bloomDown[i]);
      src = this.bloomDown[i];
    }
    let prev = this.bloomDown[this.bloomDown.length - 1];
    for (let i = this.bloomDown.length - 2; i >= 0; i--) {
      const u = this.up.uniforms;
      u.uTex.value = prev.texture; u.uPrev.value = this.bloomDown[i].texture;
      u.uTexel.value.set(1 / prev.width, 1 / prev.height); u.uRadius.value = 1.0;
      this.up.render(r, this.bloomUp[i]);
      prev = this.bloomUp[i];
    }

    // 5. exposure adaptation
    this.lum.uniforms.uTex.value = this.compRT.texture;
    this.lum.render(r, this.lumRT);
    const a = this.adapt.uniforms;
    const next = this.adaptRT[1 - this.adaptIdx];
    a.uLum.value = this.lumRT.texture; a.uPrev.value = this.adaptRT[this.adaptIdx].texture;
    a.uDt.value = Math.min(frame.dt, 0.1); a.uLevel.value = 7; a.uBias.value = this.exposureBias;
    this.adapt.render(r, next);
    a.uReset.value = 0;
    this.adaptIdx = 1 - this.adaptIdx;

    // 6. tone map to screen
    const f = this.final.uniforms;
    f.uTex.value = this.compRT.texture; f.uBloom.value = prev.texture; f.uExposure.value = next.texture;
    f.uBloomStrength.value = this.bloomStrength * (frame.bloomBoost ?? 1);
    f.uManualExposure.value = this.manualExposure; f.uTime.value = this.time % 100;
    this.final.render(r, null);
  }
  resetExposure() { this.adapt.uniforms.uReset.value = 1; }
}
