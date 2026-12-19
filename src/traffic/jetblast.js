// Jet blast / prop wash visualisation: exhaust velocity contours behind each engine, scaled by
// the aircraft type (manufacturer airport-planning data) and the thrust state inferred from the
// live track (idle taxi, breakaway, take-off).
import * as THREE from 'three';

const VERT = /* glsl */`
#include <common>
#include <logdepthbuf_pars_vertex>
varying vec3 vLocal;
void main() { vLocal = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
#include <logdepthbuf_vertex>
}`;
const FRAG = /* glsl */`
#include <common>
#include <logdepthbuf_pars_fragment>
uniform float uTime; uniform float uLum; uniform float uPower;
varying vec3 vLocal;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7))) * 43758.5453); }
float noise(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.-2.*f); return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y); }
void main() {
  #include <logdepthbuf_fragment>
  // local cone: z in [0,1] along the blast, radial distance normalised
  float z = clamp(vLocal.z, 0.0, 1.0);
  float r = length(vLocal.xy) / max(0.08 + z * 0.92, 1e-3);
  // velocity contours (100 / 50 / 35 kt style bands)
  vec3 hot = vec3(1.0, 0.12, 0.05), mid = vec3(1.0, 0.55, 0.05), cool = vec3(1.0, 0.92, 0.25);
  vec3 col = z < 0.3 ? mix(hot, mid, smoothstep(0.2, 0.3, z)) : mix(mid, cool, smoothstep(0.55, 0.75, z));
  float flow = noise(vec2(vLocal.z * 14.0 - uTime * 6.0 * uPower, atan(vLocal.y, vLocal.x) * 3.0));
  float a = (1.0 - smoothstep(0.75, 1.0, z)) * (1.0 - smoothstep(0.6, 1.0, r)) * (0.35 + 0.65 * flow);
  float bands = 0.75 + 0.25 * smoothstep(0.02, 0.0, abs(fract(z * 3.333) - 0.5) - 0.47);
  gl_FragColor = vec4(col * uLum, a * 0.42 * bands);
}`;

export class JetBlast {
  constructor(scene) {
    this.group = new THREE.Group(); scene.add(this.group);
    this.pool = [];
    const g = new THREE.ConeGeometry(1, 1, 24, 6, true);
    g.rotateX(-Math.PI / 2); g.translate(0, 0, 0.5); // apex at z=0 opening towards +z (aft)
    // flip so the cone is narrow at the nozzle and widens aft
    const p = g.attributes.position;
    for (let i = 0; i < p.count; i++) { const z = p.getZ(i); const r = Math.hypot(p.getX(i), p.getY(i)); if (r > 0) { const k = (0.08 + z * 0.92) / r; p.setX(i, p.getX(i) * k); p.setY(i, p.getY(i) * k); } }
    this.geom = g;
    this.uniforms = { uTime: { value: 0 }, uLum: { value: 1 } };
    this.enabled = false;
  }
  material() {
    return new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG, uniforms: { ...this.uniforms, uPower: { value: 1 } }, transparent: true, depthWrite: false, side: THREE.DoubleSide });
  }
  begin(time, lum) { this.used = 0; this.uniforms.uTime.value = time; this.uniforms.uLum.value = lum; }
  // engines: Vector3 list in model space; model: Object3D (aircraft group)
  add(model, info, thrust) {
    if (!this.enabled || thrust <= 0) return;
    const [idle, brk, to] = info.blast;
    if (!to) return;
    const L = thrust >= 2 ? to : thrust >= 1.5 ? brk : idle;
    const dims = model.userData.dims;
    const engines = dims.engines || [];
    for (const e of engines) {
      let m = this.pool[this.used];
      if (!m) { m = new THREE.Mesh(this.geom, this.material()); m.frustumCulled = false; m.renderOrder = 4; this.group.add(m); this.pool.push(m); }
      this.used++;
      m.visible = true;
      // radial spread ~ 9° half-angle, flattened against the ground
      const spread = Math.tan(9 * Math.PI / 180) * L;
      m.matrix.copy(model.matrixWorld)
        .multiply(new THREE.Matrix4().makeTranslation(e.x, e.y, e.z))
        .multiply(new THREE.Matrix4().makeScale(spread, Math.min(spread, dims.gearH * 2.2 + L * 0.03), L));
      m.matrixAutoUpdate = false; m.matrixWorldNeedsUpdate = true;
      m.material.uniforms.uPower.value = thrust;
    }
  }
  end() { for (let i = this.used; i < this.pool.length; i++) this.pool[i].visible = false; }
}

// 0 = engines off, 1 = idle, 1.5 = breakaway, 2 = take-off
export function thrustState(a, s) {
  const p = s.phase;
  if (p === 'takeoff' || (!s.ground && s.agl != null && s.agl < 120 && s.vs > 1)) return 2;
  if (p === 'taxi') return a.acc > 0.25 && s.gs < 4 ? 1.5 : 1;
  if (p === 'runway' || p === 'landing') return 1;
  if (p === 'pushback') return 1;
  return 0;
}
