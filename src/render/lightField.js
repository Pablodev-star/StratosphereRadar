// GPU light points: runway/taxiway/approach lights, PAPI, stop bars, aircraft nav/strobe/beacon,
// street lamps, car head/tail lights... Rendered as energy-conserving HDR glows that shrink to
// stars with distance and grow halos in fog (bloom does the rest).
import * as THREE from 'three';

// flash modes
export const STEADY = 0, STROBE = 1, BEACON = 2, RABBIT = 3, PAPI = 4, BLINK = 5, WIGWAG = 6;

const VERT = /* glsl */`
#include <common>
#include <logdepthbuf_pars_vertex>
attribute vec3 offset;
attribute vec3 lcolor;
attribute vec4 lparams;   // size(m), mode, phase, directional cone (cos, 0 = omni)
attribute vec3 ldir;      // main emission direction (world, normalised) or PAPI approach axis
uniform float uTime;
uniform vec2 uInvRes;
uniform float uPxScale;   // pixels per metre at 1 m distance
uniform float uHalo;      // fog halo multiplier
uniform float uGlobalOn;
uniform vec3 uUp;
uniform vec3 uObserver;   // optional observer override (camera-relative, view space) for PAPI
uniform float uUseObserver;
varying vec3 vCol;
varying vec2 vUv;
varying float vHalo;
void main() {
  vec3 corner = position; // quad corners in [-1,1]
  vec4 c = modelViewMatrix * vec4(offset, 1.0);
  float dist = length(c.xyz);
  float size = lparams.x;
  int mode = int(lparams.y + 0.5);
  float phase = lparams.z;
  float on = 1.0;
  float t = uTime + phase;
  if (mode == 1) { float k = mod(t, 1.2); on = (k < 0.05 || (k > 0.14 && k < 0.19)) ? 6.0 : 0.0; }
  else if (mode == 2) { float k = mod(t, 1.0); on = smoothstep(0.0, 0.05, k) * (1.0 - smoothstep(0.1, 0.25, k)) * 3.0; }
  else if (mode == 3) { float k = mod(uTime * 2.0 - phase, 1.0); on = k < 0.04 ? 12.0 : 0.0; }
  else if (mode == 5) { on = step(0.5, fract(t * 0.75)); }
  else if (mode == 6) { on = step(0.5, fract(t * 0.5)); }
  vec3 col = lcolor;
  // directional emission
  vec3 dirV = normalize(mat3(viewMatrix) * mat3(modelMatrix) * ldir);
  vec3 toCam = normalize(-c.xyz);
  if (mode == 4) {
    // PAPI: white above the unit's transition angle, red below (2-3' transition band)
    vec3 obs = uUseObserver > 0.5 ? normalize(uObserver - c.xyz) : toCam;
    vec3 upV = normalize(mat3(viewMatrix) * uUp);
    float elev = degrees(asin(clamp(dot(obs, upV), -1.0, 1.0)));
    float w = smoothstep(lparams.w - 0.04, lparams.w + 0.04, elev);
    col = mix(vec3(1.0, 0.04, 0.02), vec3(1.0, 0.95, 0.85), w) * dot(lcolor, vec3(0.333));
    float facing = dot(normalize(obs - upV * dot(obs, upV)), dirV);
    on *= smoothstep(0.5, 0.9, facing);
  } else if (lparams.w > 0.0) {
    float d = dot(toCam, dirV);
    on *= smoothstep(lparams.w - 0.15, lparams.w + 0.1, d) + 0.03;
  }
  on *= uGlobalOn;
  // projected size: physical size vs. a minimum pixel footprint (energy conserving)
  float px = size * uPxScale / max(dist, 0.1);
  float minPx = 2.2;
  float k = px < minPx ? (px * px) / (minPx * minPx) : 1.0;
  float halo = uHalo;
  float drawPx = max(px, minPx) * (2.2 + halo * 4.0);
  vHalo = halo;
  vCol = col * on * k;
  vUv = corner.xy;
  // pull the sprite towards the camera so its glow is not cut by the surface it sits on
  float radiusM = drawPx * max(dist, 0.1) / uPxScale;
  c.xyz += toCam * min(dist * 0.5, radiusM * 1.2 + 0.5);
  vec4 clip = projectionMatrix * c;
  clip.xy += corner.xy * drawPx * uInvRes * clip.w;
  gl_Position = clip;
  #include <logdepthbuf_vertex>
}`;

const FRAG = /* glsl */`
#include <common>
#include <logdepthbuf_pars_fragment>
varying vec3 vCol;
varying vec2 vUv;
varying float vHalo;
void main() {
  #include <logdepthbuf_fragment>
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;
  float core = exp(-r2 * 30.0);
  float glow = exp(-r2 * 9.0) * 0.025 + exp(-r2 * 3.0) * vHalo * 0.06;
  gl_FragColor = vec4(vCol * (core + glow), 1.0);
}`;

export const lightUniforms = {
  uTime: { value: 0 }, uPxScale: { value: 1000 }, uHalo: { value: 0 }, uInvRes: { value: new THREE.Vector2(1, 1) },
};

export class LightField {
  constructor(capacity = 1024, opts = {}) {
    this.capacity = capacity; this.count = 0;
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    this.offset = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.color = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.params = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    this.dir = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    for (const a of [this.offset, this.color, this.params, this.dir]) a.setUsage(opts.dynamic ? THREE.DynamicDrawUsage : THREE.StaticDrawUsage);
    g.setAttribute('offset', this.offset); g.setAttribute('lcolor', this.color); g.setAttribute('lparams', this.params); g.setAttribute('ldir', this.dir);
    g.instanceCount = 0;
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG,
      uniforms: { ...lightUniforms, uGlobalOn: { value: 1 }, uUp: { value: new THREE.Vector3(0, 0, 1) }, uObserver: { value: new THREE.Vector3() }, uUseObserver: { value: 0 } },
      blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 5;
    this.geometry = g;
  }
  clear() { this.count = 0; this.geometry.instanceCount = 0; }
  // position relative to this.mesh.position (local metres), color = HDR rgb
  add(x, y, z, r, g, b, size = 0.4, mode = STEADY, phase = 0, dx = 0, dy = 0, dz = 0, cone = 0) {
    if (this.count >= this.capacity) this.grow();
    const i = this.count++;
    this.offset.array.set([x, y, z], i * 3);
    this.color.array.set([r, g, b], i * 3);
    this.params.array.set([size, mode, phase, cone], i * 4);
    this.dir.array.set([dx, dy, dz], i * 3);
    return i;
  }
  set(i, x, y, z) { this.offset.array[i * 3] = x; this.offset.array[i * 3 + 1] = y; this.offset.array[i * 3 + 2] = z; }
  setColor(i, r, g, b) { this.color.array[i * 3] = r; this.color.array[i * 3 + 1] = g; this.color.array[i * 3 + 2] = b; }
  setDir(i, x, y, z) { this.dir.array[i * 3] = x; this.dir.array[i * 3 + 1] = y; this.dir.array[i * 3 + 2] = z; }
  grow() {
    const n = this.capacity * 2;
    for (const [k, s] of [['offset', 3], ['color', 3], ['params', 4], ['dir', 3]]) {
      const a = new Float32Array(n * s); a.set(this[k].array); this[k] = new THREE.InstancedBufferAttribute(a, s);
      this[k].setUsage(THREE.DynamicDrawUsage);
    }
    const g = this.geometry;
    g.setAttribute('offset', this.offset); g.setAttribute('lcolor', this.color); g.setAttribute('lparams', this.params); g.setAttribute('ldir', this.dir);
    this.capacity = n;
  }
  commit() {
    this.geometry.instanceCount = this.count;
    for (const a of [this.offset, this.color, this.params, this.dir]) { a.needsUpdate = true; a.clearUpdateRanges?.(); }
  }
}
