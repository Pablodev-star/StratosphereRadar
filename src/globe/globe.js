// Quadtree globe on the WGS84 ellipsoid with screen-space-error LOD, horizon & frustum culling,
// terrain meshes built in workers and progressive imagery refinement.
import * as THREE from 'three';
import { geodeticToEcef, tileToLat, tileToLon, lonToTileX, latToTileY, MERC_MAX_LAT, DEG } from '../core/geo.js';
import { createTerrainMaterial, terrainShared, BLANK_TEXTURE } from './terrainMaterial.js';
import { imageryUrl, maxImageryZoom, FetchQueue } from './imagery.js';

const SEG = 32;
const MAX_Z = 19;
const R_MIN = 6356752;

class Tile {
  constructor(z, x, y, parent) {
    this.z = z; this.x = x; this.y = y; this.parent = parent; this.key = `${z}/${x}/${y}`;
    this.children = null; this.state = 'new'; this.mesh = null; this.material = null;
    this.tex = null; this.texState = 'none'; this.lastUsed = 0; this.grid = null;
    this.priority = 0; this.night = null;
    // approximate bounds before geometry arrives
    const lat0 = tileToLat(y, z), lat1 = tileToLat(y + 1, z), lon0 = tileToLon(x, z), lon1 = tileToLon(x + 1, z);
    this.lat0 = lat1; this.lat1 = lat0; this.lon0 = lon0; this.lon1 = lon1; // lat0 < lat1
    const c = geodeticToEcef((lat0 + lat1) / 2, (lon0 + lon1) / 2, 0);
    const corners = [[lat0, lon0], [lat0, lon1], [lat1, lon0], [lat1, lon1]].map(([a, b]) => geodeticToEcef(a, b, 0));
    if (z < 2) { this.center = new THREE.Vector3(); this.radius = 7e6; }
    else {
      this.center = c; this.radius = Math.max(...corners.map(p => p.distanceTo(c))) + 9000;
    }
    this.sizeM = corners[0].distanceTo(corners[1]) || 1;
    const mid = corners[0].clone().lerp(corners[3], 0.5);
    this.sizeM = Math.max(this.sizeM, corners[0].distanceTo(corners[2]), mid.length() > 0 ? 1 : 1);
  }
  contains(lat, lon) { return lat >= this.lat0 && lat <= this.lat1 && lon >= this.lon0 && lon <= this.lon1; }
}

export class Globe {
  constructor(scene, opts = {}) {
    this.scene = scene;
    this.group = new THREE.Group(); this.group.name = 'globe';
    scene.add(this.group);
    this.imageryMode = opts.imagery ?? 's2';
    this.lodFactor = opts.lodFactor ?? 1.0;
    this.exaggeration = 1;
    this.frame = 0;
    this.tiles = new Map();
    this.roots = [];
    for (let x = 0; x < 2; x++) for (let y = 0; y < 2; y++) this.roots.push(this.getTile(1, x, y, null));
    const nW = Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 4) - 1));
    this.workers = []; this.pending = new Map(); this.nextId = 1;
    for (let i = 0; i < nW; i++) {
      const w = new Worker(new URL('./tileWorker.js', import.meta.url), { type: 'module' });
      w.onmessage = e => this.onBuilt(e.data);
      this.workers.push({ w, busy: 0 });
    }
    this.buildQueue = [];
    this.imgQueue = new FetchQueue(12);
    this.visible = [];
    this.stats = { tiles: 0, drawn: 0, loading: 0 };
    this.onTileReady = new Set();
    this.addPolarCaps();
    this.frustum = new THREE.Frustum();
    this._m = new THREE.Matrix4(); this._s = new THREE.Sphere();
  }

  getTile(z, x, y, parent) {
    const key = `${z}/${x}/${y}`;
    let t = this.tiles.get(key);
    if (!t) { t = new Tile(z, x, y, parent); this.tiles.set(key, t); }
    return t;
  }

  addPolarCaps() {
    const mk = (north) => {
      const pos = [], idx = [], nor = [], ll = [], hh = [], uv = [];
      const rings = 6, segs = 128;
      const c0 = geodeticToEcef(north ? 90 : -90, 0, 0);
      for (let r = 0; r <= rings; r++) {
        const lat = north ? 90 - (90 - MERC_MAX_LAT) * (r / rings) : -90 + (90 - MERC_MAX_LAT) * (r / rings);
        for (let s = 0; s <= segs; s++) {
          const lon = -180 + 360 * s / segs;
          const p = geodeticToEcef(lat, lon, north ? 0 : 2800 * (1 - r / rings * 0.3));
          pos.push(p.x - c0.x, p.y - c0.y, p.z - c0.z);
          const n = p.clone().normalize(); nor.push(n.x, n.y, n.z); ll.push(lat, lon); hh.push(north ? -1 : 2800); uv.push(0, 0);
        }
      }
      for (let r = 0; r < rings; r++) for (let s = 0; s < segs; s++) {
        const a = r * (segs + 1) + s, b = a + 1, c = a + segs + 1, d = c + 1;
        if (north) idx.push(a, b, c, b, d, c); else idx.push(a, c, b, b, c, d);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      g.setAttribute('latlon', new THREE.Float32BufferAttribute(ll, 2));
      g.setAttribute('height', new THREE.Float32BufferAttribute(hh, 1));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      g.setIndex(idx);
      const m = createTerrainMaterial();
      m.uniforms.uHasMap.value = 1;
      const tex = new THREE.DataTexture(new Uint8Array(north ? [200, 210, 220, 255] : [235, 240, 245, 255]), 1, 1);
      tex.colorSpace = THREE.SRGBColorSpace; tex.needsUpdate = true;
      m.uniforms.uMap.value = tex;
      m.side = THREE.DoubleSide;
      const mesh = new THREE.Mesh(g, m); mesh.position.copy(c0); mesh.frustumCulled = false;
      this.group.add(mesh);
    };
    mk(true); mk(false);
  }

  setImagery(mode) {
    if (mode === this.imageryMode) return;
    this.imageryMode = mode;
    for (const t of this.tiles.values()) { if (t.tex) { t.tex.dispose(); t.tex = null; } t.texState = 'none'; t.imgAbort?.abort(); }
  }

  // ---------------------------------------------------------------- per-frame update
  update(camera, viewportH) {
    this.frame++;
    this._m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this._m, THREE.WebGLCoordinateSystem, camera.reversedDepth);
    this.camPos = camera.position;
    this.camDist = camera.position.length();
    this.cvn = camera.position.clone().normalize();
    this.horizonPlane = (R_MIN * R_MIN) / Math.max(this.camDist, R_MIN + 1);
    this.pxFactor = viewportH / (2 * Math.tan((camera.fov * DEG) / 2));
    for (const t of this.visible) t.mesh.visible = false;
    this.visible.length = 0;
    for (const r of this.roots) this.visit(r);
    for (const t of this.visible) { t.mesh.visible = true; this.bindImagery(t); }
    this.pumpBuilds();
    if (this.frame % 60 === 0) this.evict();
    this.stats.tiles = this.tiles.size; this.stats.drawn = this.visible.length;
  }

  isVisible(t) {
    this._s.set(t.center, t.radius);
    if (t.z >= 2 && !this.frustum.intersectsSphere(this._s)) return false;
    if (t.z >= 3) {
      // horizon culling against the inner sphere
      const d = t.center.dot(this.cvn);
      if (d + t.radius < this.horizonPlane) {
        // fully behind the horizon plane: visible only if the camera can see over it
        const toTile = t.center.clone().sub(this.camPos);
        const along = toTile.dot(this.cvn);
        if (along < -t.radius) return false;
      }
    }
    return true;
  }

  screenSize(t) {
    const dist = Math.max(1, this.camPos.distanceTo(t.center) - t.radius * 0.5);
    return (t.sizeM / dist) * this.pxFactor;
  }

  visit(t) {
    if (!this.isVisible(t)) return;
    t.lastUsed = this.frame;
    const px = this.screenSize(t);
    t.priority = px;
    if (t.state === 'new') this.requestBuild(t);
    const split = t.z < 2 || (px > 256 * this.lodFactor && t.z < MAX_Z);
    if (split) {
      if (!t.children) {
        const z = t.z + 1, x = t.x * 2, y = t.y * 2;
        t.children = [this.getTile(z, x, y, t), this.getTile(z, x + 1, y, t), this.getTile(z, x, y + 1, t), this.getTile(z, x + 1, y + 1, t)];
      }
      let ready = true;
      for (const c of t.children) {
        c.lastUsed = this.frame;
        if (c.state !== 'ready') { ready = false; if (c.state === 'new') { c.priority = px / 2; this.requestBuild(c); } }
      }
      if (ready || t.state !== 'ready') {
        if (ready) { for (const c of t.children) this.visit(c); return; }
      }
    }
    if (t.state === 'ready') this.visible.push(t);
  }

  requestBuild(t) {
    if (t.state !== 'new') return;
    t.state = 'queued';
    this.buildQueue.push(t);
  }
  pumpBuilds() {
    if (!this.buildQueue.length) return;
    this.buildQueue = this.buildQueue.filter(t => this.frame - t.lastUsed < 30 || (t.state = 'new', false));
    this.buildQueue.sort((a, b) => b.priority - a.priority);
    for (const wk of this.workers) {
      while (wk.busy < 3 && this.buildQueue.length) {
        const t = this.buildQueue.shift();
        const id = this.nextId++;
        t.state = 'building'; this.pending.set(id, t); wk.busy++;
        t.worker = wk;
        wk.w.postMessage({ id, z: t.z, x: t.x, y: t.y, seg: SEG, exaggeration: this.exaggeration });
      }
    }
    this.stats.loading = this.pending.size + this.buildQueue.length;
  }

  onBuilt(d) {
    const t = this.pending.get(d.id); if (!t) return;
    this.pending.delete(d.id); t.worker.busy--;
    if (t.state !== 'building') return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(d.pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(d.nor, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(d.uvs, 2));
    g.setAttribute('latlon', new THREE.BufferAttribute(d.latlon, 2));
    g.setAttribute('height', new THREE.BufferAttribute(d.heights, 1));
    g.setIndex(new THREE.BufferAttribute(d.idx, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), d.radius);
    const m = createTerrainMaterial();
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set(d.center[0], d.center[1], d.center[2]);
    mesh.matrixAutoUpdate = false; mesh.updateMatrix();
    mesh.visible = false; mesh.frustumCulled = false;
    mesh.userData.tile = t;
    t.mesh = mesh; t.material = m; t.grid = d.grid; t.minH = d.minH; t.maxH = d.maxH;
    if (t.z >= 2) { t.center = mesh.position.clone(); t.radius = d.radius + 50; }
    t.state = 'ready';
    this.group.add(mesh);
    for (const f of this.onTileReady) f(t);
  }

  // ---------------------------------------------------------------- imagery
  bindImagery(t) {
    const maxZ = maxImageryZoom(this.imageryMode);
    const own = t.z <= maxZ ? t : null;
    if (own && own.texState === 'none') this.requestImagery(own);
    // find nearest ancestor (or self) with a texture
    let a = t;
    while (a && !(a.tex && a.texState === 'ready')) a = a.parent;
    const u = t.material.uniforms;
    if (!a) { u.uHasMap.value = 0; return; }
    u.uHasMap.value = 1; u.uMap.value = a.tex;
    const dz = t.z - a.z, s = 1 / 2 ** dz;
    u.uUvT.value.set((t.x - a.x * 2 ** dz) * s, (t.y - a.y * 2 ** dz) * s, s, s);
    // if no texture at our own level yet and we are beyond maxZ, make sure the max-level ancestor loads
    if (!own) {
      let b = t; while (b && b.z > maxZ) b = b.parent;
      if (b && b.texState === 'none') { b.lastUsed = this.frame; this.requestImagery(b); }
    }
  }

  requestImagery(t) {
    t.texState = 'loading';
    const ctrl = new AbortController(); t.imgAbort = ctrl;
    const src = imageryUrl(this.imageryMode, t.z, t.x, t.y);
    this.imgQueue.push({
      priority: () => t.priority - (this.frame - t.lastUsed) * 50,
      cancelled: () => this.frame - t.lastUsed > 90,
      onCancel: () => { t.texState = 'none'; },
      run: async () => {
        const load = async url => {
          const r = await fetch(url, { signal: ctrl.signal, mode: 'cors' });
          if (!r.ok) throw new Error(r.status);
          return createImageBitmap(await r.blob());
        };
        try {
          let bmp;
          try { bmp = await load(src.url); } catch (e) { if (src.fallback && e.name !== 'AbortError') bmp = await load(src.fallback); else throw e; }
          const tex = new THREE.Texture(bmp);
          tex.colorSpace = THREE.SRGBColorSpace; tex.flipY = false;
          tex.anisotropy = 8; tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
          tex.needsUpdate = true;
          t.tex = tex; t.texState = 'ready';
        } catch (e) {
          t.texState = e.name === 'AbortError' ? 'none' : 'failed';
        }
      },
    });
  }

  // ---------------------------------------------------------------- memory
  evict() {
    const LIMIT = 900;
    if (this.tiles.size < LIMIT) return;
    const old = [...this.tiles.values()].filter(t => t.z > 1 && this.frame - t.lastUsed > 120 && t.state !== 'building')
      .sort((a, b) => a.lastUsed - b.lastUsed);
    let n = this.tiles.size - LIMIT * 0.8;
    for (const t of old) {
      if (n-- <= 0) break;
      this.disposeTile(t);
    }
  }
  disposeTile(t) {
    if (t.children) for (const c of t.children) this.disposeTile(c);
    if (t.mesh) { this.group.remove(t.mesh); t.mesh.geometry.dispose(); t.material.dispose(); }
    if (t.tex) t.tex.dispose();
    t.night?.dispose?.();
    t.imgAbort?.abort();
    this.tiles.delete(t.key);
    if (t.parent?.children) t.parent.children = null;
    t.state = 'disposed';
  }

  // ---------------------------------------------------------------- queries
  // best available terrain height (m) at lat/lon from loaded tiles
  heightAt(lat, lon) {
    for (let z = MAX_Z; z >= 2; z--) {
      const x = Math.floor(lonToTileX(lon, z)), y = Math.floor(latToTileY(lat, z));
      const t = this.tiles.get(`${z}/${x}/${y}`);
      if (!t || !t.grid) continue;
      const fx = (lonToTileX(lon, z) - x) * SEG, fy = (latToTileY(lat, z) - y) * SEG;
      const i0 = Math.min(SEG - 1, Math.floor(fx)), j0 = Math.min(SEG - 1, Math.floor(fy));
      const tx = fx - i0, ty = fy - j0, n = SEG + 1, g = t.grid;
      const a = g[j0 * n + i0], b = g[j0 * n + i0 + 1], c = g[(j0 + 1) * n + i0], d = g[(j0 + 1) * n + i0 + 1];
      // triangle interpolation matching the mesh (a,c,b) / (b,c,d)
      if (tx + ty <= 1) return a + (b - a) * tx + (c - a) * ty;
      return d + (c - d) * (1 - tx) + (b - d) * (1 - ty);
    }
    return null;
  }
  readyTiles() { return this.visible; }
}

export { terrainShared, BLANK_TEXTURE };
