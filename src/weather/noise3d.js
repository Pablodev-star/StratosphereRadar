// Tileable 3D cloud noise generated on the GPU into 3D textures (Perlin-Worley shape noise and
// Worley detail noise, as used by modern real-time volumetric cloud renderers).
import * as THREE from 'three';
import { FullscreenPass } from '../render/fullscreen.js';

const NOISE_FRAG = /* glsl */`
precision highp float;
uniform float uZ;      // slice coordinate 0..1
uniform int uKind;     // 0 shape, 1 detail
in vec2 vUv;
out vec4 fragColor;

vec3 hash3(vec3 p) {
  p = vec3(dot(p, vec3(127.1, 311.7, 74.7)), dot(p, vec3(269.5, 183.3, 246.1)), dot(p, vec3(113.5, 271.9, 124.6)));
  return fract(sin(p) * 43758.5453123);
}
// periodic worley: returns 1 - F1 distance
float worley(vec3 p, float period) {
  vec3 id = floor(p), f = fract(p);
  float d = 1e9;
  for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) for (int z = -1; z <= 1; z++) {
    vec3 o = vec3(x, y, z);
    vec3 c = mod(id + o, period);
    vec3 r = o + hash3(c) - f;
    d = min(d, dot(r, r));
  }
  return 1.0 - clamp(sqrt(d), 0.0, 1.0);
}
// periodic gradient noise
float gnoise(vec3 p, float period) {
  vec3 i = floor(p), f = fract(p);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float n[8];
  for (int k = 0; k < 8; k++) {
    vec3 o = vec3(k & 1, (k >> 1) & 1, (k >> 2) & 1);
    vec3 g = hash3(mod(i + o, period)) * 2.0 - 1.0;
    n[k] = dot(normalize(g + 1e-5), f - o);
  }
  return mix(mix(mix(n[0], n[1], u.x), mix(n[2], n[3], u.x), u.y), mix(mix(n[4], n[5], u.x), mix(n[6], n[7], u.x), u.y), u.z);
}
float perlinFbm(vec3 p, float freq) {
  float a = 0.5, s = 0.0, w = 0.0;
  for (int o = 0; o < 5; o++) { s += a * gnoise(p * freq, freq); w += a; a *= 0.5; freq *= 2.0; }
  return s / w * 0.5 + 0.5;
}
float worleyFbm(vec3 p, float freq) {
  return worley(p * freq, freq) * 0.625 + worley(p * freq * 2.0, freq * 2.0) * 0.25 + worley(p * freq * 4.0, freq * 4.0) * 0.125;
}
float remap(float v, float a, float b, float c, float d) { return c + (v - a) / (b - a) * (d - c); }

void main() {
  vec3 p = vec3(vUv, uZ);
  if (uKind == 0) {
    float pf = perlinFbm(p, 4.0);
    float wf = worleyFbm(p, 4.0);
    float pw = clamp(remap(pf, wf - 1.0, 1.0, 0.0, 1.0), 0.0, 1.0);
    fragColor = vec4(pw, worleyFbm(p, 4.0), worleyFbm(p, 8.0), worleyFbm(p, 16.0));
  } else {
    fragColor = vec4(worleyFbm(p, 2.0), worleyFbm(p, 4.0), worleyFbm(p, 8.0), 1.0);
  }
}
`;

function make(renderer, size, kind) {
  const rt = new THREE.WebGL3DRenderTarget(size, size, size, { format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: false });
  const t = rt.texture;
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
  t.minFilter = t.magFilter = THREE.LinearFilter;
  const pass = new FullscreenPass(NOISE_FRAG, { uZ: { value: 0 }, uKind: { value: kind } });
  const prev = renderer.getRenderTarget();
  for (let z = 0; z < size; z++) {
    pass.uniforms.uZ.value = (z + 0.5) / size;
    renderer.setRenderTarget(rt, z);
    renderer.render(pass.scene, pass.camera);
  }
  renderer.setRenderTarget(prev);
  pass.material.dispose();
  return rt;
}

export function buildCloudNoise(renderer, quality) {
  return { shape: make(renderer, quality >= 2 ? 128 : 96, 0).texture, detail: make(renderer, 32, 1).texture };
}
