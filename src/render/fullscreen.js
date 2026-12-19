import * as THREE from 'three';

export const FS_VERT = /* glsl */`
in vec3 position;
out vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const tri = new THREE.BufferGeometry();
tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));

export class FullscreenPass {
  constructor(fragmentShader, uniforms = {}, defines = {}) {
    this.material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: FS_VERT, fragmentShader, uniforms, defines,
      depthTest: false, depthWrite: false,
    });
    this.mesh = new THREE.Mesh(tri, this.material);
    this.mesh.frustumCulled = false;
    this.scene = new THREE.Scene(); this.scene.add(this.mesh);
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  }
  get uniforms() { return this.material.uniforms; }
  render(renderer, target) {
    renderer.setRenderTarget(target ?? null);
    renderer.render(this.scene, this.camera);
  }
}
