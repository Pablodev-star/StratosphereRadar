// Real sky: Hipparcos stars (mag <= 7.5, true colours from B-V), the Milky Way drawn from
// its measured brightness contours, the Sun and Moon at true distance and size.
import * as THREE from 'three';
import { AU, SUN_RADIUS, MOON_RADIUS, sunEcef, moonEcef, gmst } from '../core/astro.js';
import { DEG } from '../core/geo.js';

const SKY_R = 1e11; // celestial sphere radius used for drawing "infinitely" distant things

function bvToRGB(bv) {
  // Ballesteros' formula -> temperature -> approximate blackbody colour
  const t = 4600 * (1 / (0.92 * bv + 1.7) + 1 / (0.92 * bv + 0.62));
  const x = t / 100;
  let r, g, b;
  if (x <= 66) { r = 255; g = 99.47 * Math.log(x) - 161.12; b = x <= 19 ? 0 : 138.52 * Math.log(x - 10) - 305.04; }
  else { r = 329.7 * Math.pow(x - 60, -0.1332); g = 288.12 * Math.pow(x - 60, -0.0755); b = 255; }
  return [r, g, b].map(v => Math.min(255, Math.max(0, v)) / 255);
}

export class Sky {
  constructor(scene) {
    this.scene = scene;
    this.celestial = new THREE.Group(); // ECI frame, rotated by -GMST into ECEF each frame
    this.celestial.name = 'celestial';
    scene.add(this.celestial);
    this.sunPos = new THREE.Vector3(); this.moonPos = new THREE.Vector3();
    this.sunDir = new THREE.Vector3(); this.moonDir = new THREE.Vector3();
    this.makeSun(); this.makeMoon();
    this.loadStars(); this.loadMilkyWay();
    this.starsVisible = true;
  }

  makeSun() {
    // true-scale photosphere with limb darkening; HDR so bloom produces the glare
    const g = new THREE.SphereGeometry(SUN_RADIUS, 48, 24);
    const m = new THREE.ShaderMaterial({
      uniforms: { uI: { value: 6.0e4 } },
      vertexShader: `#include <common>
#include <logdepthbuf_pars_vertex>
varying vec3 vN; varying vec3 vV;
void main(){ vec4 mv = modelViewMatrix*vec4(position,1.); vN = normalize(normalMatrix*normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix*mv;
#include <logdepthbuf_vertex>
}`,
      fragmentShader: `#include <common>
#include <logdepthbuf_pars_fragment>
uniform float uI; varying vec3 vN; varying vec3 vV;
void main(){
#include <logdepthbuf_fragment>
 float mu = clamp(dot(vN, vV), 0.0, 1.0);
 vec3 u = vec3(0.85, 0.80, 0.70);
 vec3 limb = 1.0 - u * (1.0 - pow(mu, 0.6));
 gl_FragColor = vec4(uI * limb * vec3(1.0, 0.96, 0.90), 1.0); }`,
    });
    this.sun = new THREE.Mesh(g, m); this.sun.frustumCulled = false; this.sun.name = 'sun';
    this.scene.add(this.sun);
  }

  makeMoon() {
    const g = new THREE.SphereGeometry(MOON_RADIUS, 64, 32);
    const m = new THREE.ShaderMaterial({
      uniforms: { uSunDir: { value: new THREE.Vector3() }, uI: { value: 6.4 } },
      vertexShader: `#include <common>
#include <logdepthbuf_pars_vertex>
varying vec3 vNW; varying vec3 vP;
void main(){ vNW = normalize(mat3(modelMatrix)*normal); vP = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.);
#include <logdepthbuf_vertex>
}`,
      fragmentShader: `#include <common>
#include <logdepthbuf_pars_fragment>
uniform vec3 uSunDir; uniform float uI; varying vec3 vNW; varying vec3 vP;
float h(vec3 p){ return fract(sin(dot(p, vec3(12.9898,78.233,45.164)))*43758.5453); }
float n3(vec3 p){ vec3 i=floor(p), f=fract(p); f=f*f*(3.-2.*f);
 return mix(mix(mix(h(i),h(i+vec3(1,0,0)),f.x),mix(h(i+vec3(0,1,0)),h(i+vec3(1,1,0)),f.x),f.y),mix(mix(h(i+vec3(0,0,1)),h(i+vec3(1,0,1)),f.x),mix(h(i+vec3(0,1,1)),h(i+vec3(1,1,1)),f.x),f.y),f.z); }
void main(){
#include <logdepthbuf_fragment>
 vec3 q = normalize(vP) * 3.0;
 float maria = smoothstep(0.45, 0.62, n3(q) * 0.6 + n3(q * 2.3) * 0.3 + n3(q * 7.0) * 0.1);
 float alb = mix(0.16, 0.08, maria) * (0.85 + 0.3 * n3(q * 25.0));
 float l = max(dot(normalize(vNW), uSunDir), 0.0);
 gl_FragColor = vec4(vec3(alb * l * uI), 1.0); }`,
    });
    this.moon = new THREE.Mesh(g, m); this.moon.frustumCulled = false; this.moon.name = 'moon';
    this.scene.add(this.moon);
  }

  async loadStars() {
    try {
      const buf = await (await fetch(new URL('data/sky/stars.bin', document.baseURI))).arrayBuffer();
      const a = new Float32Array(buf), n = a.length / 4;
      const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), size = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const ra = a[i * 4] * DEG, dec = a[i * 4 + 1] * DEG, mag = a[i * 4 + 2], bv = a[i * 4 + 3];
        pos[i * 3] = Math.cos(dec) * Math.cos(ra); pos[i * 3 + 1] = Math.cos(dec) * Math.sin(ra); pos[i * 3 + 2] = Math.sin(dec);
        const [r, g, b] = bvToRGB(bv);
        const flux = Math.pow(10, -0.4 * (mag + 1.0));
        col[i * 3] = r * flux; col[i * 3 + 1] = g * flux; col[i * 3 + 2] = b * flux;
        size[i] = mag;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geo.setAttribute('mag', new THREE.BufferAttribute(size, 1));
      const mat = new THREE.ShaderMaterial({
        uniforms: { uR: { value: SKY_R }, uScale: { value: 1 }, uI: { value: 0.18 } },
        vertexShader: `#include <common>
#include <logdepthbuf_pars_vertex>
attribute float mag; uniform float uR; uniform float uScale; varying vec3 vC; varying float vA;
void main(){ vec4 mv = modelViewMatrix * vec4(position * uR, 1.0);
 gl_Position = projectionMatrix * mv;
 float s = clamp(3.6 - mag * 0.42, 1.0, 5.0) * uScale; gl_PointSize = s; vC = color; vA = 1.0 / (s * s);
#include <logdepthbuf_vertex>
}`,
        fragmentShader: `#include <common>
#include <logdepthbuf_pars_fragment>
uniform float uI; varying vec3 vC; varying float vA;
void main(){
#include <logdepthbuf_fragment>
 vec2 d = gl_PointCoord - 0.5; float f = exp(-dot(d,d)*14.0);
 gl_FragColor = vec4(vC * f * uI / max(vA * 6.0, 0.05), 1.0); }`,
        vertexColors: true, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
      });
      this.stars = new THREE.Points(geo, mat); this.stars.frustumCulled = false; this.stars.renderOrder = -10;
      this.celestial.add(this.stars);
    } catch (e) { console.warn('stars', e); }
  }

  async loadMilkyWay() {
    // Equirectangular RA/Dec texture rendered from the measured Milky Way isophotes (5 levels).
    try {
      const data = await (await fetch(new URL('data/sky/milkyway.json', document.baseURI))).json();
      const W = 2048, H = 1024;
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const g = c.getContext('2d');
      g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
      const levels = { ol1: 0.10, ol2: 0.12, ol3: 0.14, ol4: 0.16, ol5: 0.2 };
      for (const f of data) {
        const a = levels[f.id] ?? 0.1;
        g.filter = `blur(${f.id === 'ol1' ? 10 : 6}px)`;
        g.fillStyle = `rgba(255,236,215,${a})`;
        for (const poly of f.p) {
          // draw each polygon three times to handle RA wrap-around
          for (const off of [-W, 0, W]) {
            g.beginPath();
            for (const ring of poly) {
              ring.forEach(([ra, dec], i) => {
                let x = ((ra < 0 ? ra + 360 : ra) / 360) * W;
                if (i > 0) { const px = ring[i - 1][0] < 0 ? ring[i - 1][0] + 360 : ring[i - 1][0]; if (Math.abs((ra < 0 ? ra + 360 : ra) - px) > 180) x += ((ra < 0 ? ra + 360 : ra) < px ? W : -W); }
                const y = ((90 - dec) / 180) * H;
                if (i === 0) g.moveTo(x + off, y); else g.lineTo(x + off, y);
              });
              g.closePath();
            }
            g.fill('evenodd');
          }
        }
      }
      g.filter = 'none';
      // dust lanes / granularity
      // soft dust-lane mottling (low frequency, no per-pixel grain)
      g.globalCompositeOperation = 'multiply';
      for (let i = 0; i < 900; i++) {
        const x = Math.random() * W, y = Math.random() * H, r = 6 + Math.random() * 30;
        const gr = g.createRadialGradient(x, y, 0, x, y, r);
        gr.addColorStop(0, `rgba(${150 + Math.random() * 60 | 0},${140 + Math.random() * 60 | 0},${140 + Math.random() * 60 | 0},1)`);
        gr.addColorStop(1, 'rgba(255,255,255,1)');
        g.fillStyle = gr; g.fillRect(x - r, y - r, 2 * r, 2 * r);
      }
      g.globalCompositeOperation = 'source-over';
      this.setMilkyWayTexture(new THREE.CanvasTexture(c), 0.0008);
      // Try the high-resolution NASA SVS Deep Star Map if it has been bundled
      const tl = new THREE.TextureLoader();
      tl.load(new URL('data/sky/starmap_8k.jpg', document.baseURI).href, t => this.setMilkyWayTexture(t, 0.0045, true), undefined, () => {});
    } catch (e) { console.warn('milky way', e); }
  }

  setMilkyWayTexture(tex, intensity, photographic = false) {
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    if (this.mw) { const u = this.mw.material.uniforms; u.uTex.value = tex; u.uI.value = intensity; u.uFlipRA.value = photographic ? 1 : 0; return; }
    const g = new THREE.SphereGeometry(SKY_R * 1.01, 64, 32);
    const m = new THREE.ShaderMaterial({
      uniforms: { uTex: { value: tex }, uI: { value: intensity }, uFlipRA: { value: photographic ? 1 : 0 } },
      vertexShader: `#include <common>
#include <logdepthbuf_pars_vertex>
varying vec3 vD; void main(){ vD = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.);
#include <logdepthbuf_vertex>
}`,
      fragmentShader: `#include <common>
#include <logdepthbuf_pars_fragment>
uniform sampler2D uTex; uniform float uI; uniform float uFlipRA; varying vec3 vD;
void main(){
#include <logdepthbuf_fragment>
 vec3 d = normalize(vD); float ra = atan(d.y, d.x); if (ra < 0.0) ra += 2.0*PI; float dec = asin(d.z);
 vec2 uv = vec2(ra/(2.0*PI), 0.5 + dec/PI);
 gl_FragColor = vec4(texture2D(uTex, uFlipRA > 0.5 ? vec2(1.0 - uv.x, uv.y) : uv).rgb * uI, 1.0); }`,
      side: THREE.BackSide, depthWrite: false,
    });
    this.mw = new THREE.Mesh(g, m); this.mw.frustumCulled = false; this.mw.renderOrder = -20;
    this.celestial.add(this.mw);
  }

  update(ms, camera) {
    sunEcef(ms, this.sunPos); moonEcef(ms, this.moonPos);
    this.sunDir.copy(this.sunPos).normalize();
    this.moonDir.copy(this.moonPos).normalize();
    this.sun.position.copy(this.sunPos);
    this.moon.position.copy(this.moonPos);
    this.moon.material.uniforms.uSunDir.value.copy(this.sunDir);
    // celestial sphere follows the camera (it is at infinity) and rotates with sidereal time
    this.celestial.position.copy(camera.position);
    this.celestial.rotation.set(0, 0, -gmst(ms));
    if (this.stars) this.stars.visible = this.starsVisible;
    if (this.mw) this.mw.visible = this.starsVisible;
  }
}
