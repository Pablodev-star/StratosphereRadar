// Screen-space instanced icons (drawn after tone mapping, crisp at any zoom).
import * as THREE from 'three';

const VERT = /* glsl */`
precision highp float;
in vec3 position;
in vec2 uv;
in vec4 inst;     // x, y (px), size (px), rotation (rad)
in vec4 icolor;   // rgba
in float atlas;   // atlas index
uniform mat4 projectionMatrix;
uniform float uAtlasN;
out vec2 vUv; out vec4 vCol; out vec2 vLocal;
void main() {
  float c = cos(inst.w), s = sin(inst.w);
  vec2 p = position.xy * inst.z * 0.5;
  p = vec2(p.x * c - p.y * s, p.x * s + p.y * c);
  vUv = vec2((atlas + uv.x) / uAtlasN, uv.y);
  vLocal = position.xy;
  vCol = icolor;
  gl_Position = projectionMatrix * vec4(inst.xy + p, 0.0, 1.0);
}`;
const FRAG = /* glsl */`
precision highp float;
uniform sampler2D uAtlas;
uniform float uOutline;
in vec2 vUv; in vec4 vCol; in vec2 vLocal;
out vec4 fragColor;
void main() {
  float a = texture(uAtlas, vUv).a;
  // soft dark outline for contrast over bright terrain/clouds
  float o = 0.0;
  if (uOutline > 0.0) {
    float d = 1.5 / 128.0;
    o = max(max(texture(uAtlas, vUv + vec2(d, 0)).a, texture(uAtlas, vUv - vec2(d, 0)).a), max(texture(uAtlas, vUv + vec2(0, d * 4.0)).a, texture(uAtlas, vUv - vec2(0, d * 4.0)).a));
  }
  vec3 col = mix(vec3(0.02, 0.03, 0.05), vCol.rgb, a);
  float alpha = max(a, o * 0.75) * vCol.a;
  if (alpha < 0.01) discard;
  fragColor = vec4(col, alpha);
}`;

export class IconLayer {
  constructor(atlasCanvas, atlasCount, capacity = 4096) {
    this.n = atlasCount;
    const tex = new THREE.CanvasTexture(atlasCanvas); tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.premultiplyAlpha = false;
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    this.geometry = g; this.capacity = 0; this.alloc(capacity);
    this.material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VERT, fragmentShader: FRAG,
      uniforms: { uAtlas: { value: tex }, uAtlasN: { value: atlasCount }, uOutline: { value: 1 } },
      transparent: true, depthTest: false, depthWrite: false,
    });
    this.mesh = new THREE.Mesh(g, this.material); this.mesh.frustumCulled = false;
    this.count = 0;
  }
  alloc(cap) {
    this.capacity = cap;
    this.inst = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.col = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.atl = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1).setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('inst', this.inst); this.geometry.setAttribute('icolor', this.col); this.geometry.setAttribute('atlas', this.atl);
  }
  begin() { this.count = 0; }
  push(x, y, size, rot, r, g, b, a, atlas) {
    if (this.count >= this.capacity) {
      const old = [this.inst.array, this.col.array, this.atl.array];
      this.alloc(this.capacity * 2);
      this.inst.array.set(old[0]); this.col.array.set(old[1]); this.atl.array.set(old[2]);
    }
    const i = this.count++;
    this.inst.array[i * 4] = x; this.inst.array[i * 4 + 1] = y; this.inst.array[i * 4 + 2] = size; this.inst.array[i * 4 + 3] = rot;
    this.col.array[i * 4] = r; this.col.array[i * 4 + 1] = g; this.col.array[i * 4 + 2] = b; this.col.array[i * 4 + 3] = a;
    this.atl.array[i] = atlas;
  }
  end() {
    this.geometry.instanceCount = this.count;
    this.inst.needsUpdate = this.col.needsUpdate = this.atl.needsUpdate = true;
  }
}

// Shared overlay scene/camera in CSS pixels
export class Overlay {
  constructor() {
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(0, 1, 1, 0, -1, 1);
  }
  resize(w, h) { this.camera.right = w; this.camera.top = h; this.camera.updateProjectionMatrix(); this.w = w; this.h = h; }
  render(renderer) {
    renderer.setRenderTarget(null);
    renderer.render(this.scene, this.camera);
  }
}

// Project an ECEF point to CSS pixels; returns null when behind the camera or below the horizon.
const _v = new THREE.Vector3();
export function projectPoint(p, camera, w, h, out = { x: 0, y: 0, d: 0 }, occlude = true) {
  _v.copy(p).applyMatrix4(camera.matrixWorldInverse);
  if (_v.z > -0.1) return null;
  const d = -_v.z;
  _v.applyMatrix4(camera.projectionMatrix);
  out.x = (_v.x * 0.5 + 0.5) * w; out.y = (_v.y * 0.5 + 0.5) * h; out.d = d;
  if (occlude && isOccludedByEarth(camera.position, p)) return null;
  return out;
}
const R = 6356000;
export function isOccludedByEarth(c, p) {
  // segment c->p against sphere R (scaled ellipsoid approximation)
  const dx = p.x - c.x, dy = p.y - c.y, dz = (p.z - c.z) * 1.00336;
  const cz = c.z * 1.00336;
  const a = dx * dx + dy * dy + dz * dz;
  const b = 2 * (c.x * dx + c.y * dy + cz * dz);
  const cc = c.x * c.x + c.y * c.y + cz * cz - R * R;
  const disc = b * b - 4 * a * cc;
  if (disc < 0) return false;
  const t = (-b - Math.sqrt(disc)) / (2 * a);
  return t > 0 && t < 1;
}
