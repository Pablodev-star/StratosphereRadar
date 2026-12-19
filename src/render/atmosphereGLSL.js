// Physically based atmosphere (Bruneton 2017 parameterisation + Hillaire 2020 multiple
// scattering LUT). Space is scaled along Z by a/b so the WGS84 ellipsoid becomes a sphere.
export const ATMO_COMMON = /* glsl */`
const float ATM_RG = 6378137.0;
const float ATM_RT = 6478137.0;
const float ATM_ZSCALE = 1.0033640898; // a / b
const vec3  BETA_R = vec3(5.802e-6, 13.558e-6, 33.1e-6);
const float BETA_MS = 3.996e-6;
const float BETA_ME = 4.40e-6;
const vec3  BETA_O = vec3(0.650e-6, 1.881e-6, 0.085e-6);
const float ATM_PI = 3.14159265359;

vec3 toAtmo(vec3 p) { return vec3(p.xy, p.z * ATM_ZSCALE); }
float densR(float h) { return exp(-max(h, 0.0) / 8000.0); }
float densM(float h) { return exp(-max(h, 0.0) / 1200.0); }
float densO(float h) { return max(0.0, 1.0 - abs(h - 25000.0) / 15000.0); }
vec3 atmExtinction(float h) { return BETA_R * densR(h) + vec3(BETA_ME * densM(h)) + BETA_O * densO(h); }

// returns (near, far) distances, far < 0 means miss
vec2 raySphere(vec3 ro, vec3 rd, float R) {
  float b = dot(ro, rd);
  float c = dot(ro, ro) - R * R;
  float disc = b * b - c;
  if (disc < 0.0) return vec2(-1.0, -1.0);
  float s = sqrt(disc);
  return vec2(-b - s, -b + s);
}
float phaseRayleigh(float c) { return 3.0 / (16.0 * ATM_PI) * (1.0 + c * c); }
float phaseMie(float c, float g) {
  float g2 = g * g;
  return 3.0 / (8.0 * ATM_PI) * ((1.0 - g2) * (1.0 + c * c)) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5));
}

float distToTop(float r, float mu) {
  float d = r * r * (mu * mu - 1.0) + ATM_RT * ATM_RT;
  return max(0.0, -r * mu + sqrt(max(d, 0.0)));
}
vec2 transmittanceUV(float r, float mu) {
  float H = sqrt(ATM_RT * ATM_RT - ATM_RG * ATM_RG);
  float rho = sqrt(max(r * r - ATM_RG * ATM_RG, 0.0));
  float d = distToTop(r, mu);
  float dmin = ATM_RT - r, dmax = rho + H;
  float xmu = (d - dmin) / max(dmax - dmin, 1.0);
  float xr = rho / H;
  return vec2(0.5 / 256.0 + xmu * (1.0 - 1.0 / 256.0), 0.5 / 64.0 + xr * (1.0 - 1.0 / 64.0));
}
`;

export const ATMO_LOOKUP = /* glsl */`
uniform sampler2D uTransLUT;
uniform sampler2D uMsLUT;
vec3 transmittanceToTop(float r, float mu) {
  r = clamp(r, ATM_RG + 1.0, ATM_RT - 1.0);
  return texture(uTransLUT, transmittanceUV(r, mu)).rgb;
}
// sun transmittance with a soft planet shadow
vec3 sunTransmittance(vec3 pa, vec3 sunDir) {
  float r = length(pa);
  float mu = dot(pa / r, sunDir);
  float sinH = ATM_RG / r;
  float cosH = -sqrt(max(0.0, 1.0 - sinH * sinH));
  float shadow = smoothstep(-0.004, 0.004, mu - cosH);
  return transmittanceToTop(r, mu) * shadow;
}
vec3 msLookup(float r, float mu) {
  vec2 uv = vec2(mu * 0.5 + 0.5, clamp((r - ATM_RG) / (ATM_RT - ATM_RG), 0.0, 1.0));
  return texture(uMsLUT, uv).rgb;
}
`;

// Full-screen pass generating the transmittance LUT (256x64).
export const TRANSMITTANCE_FRAG = /* glsl */`
precision highp float;
${ATMO_COMMON}
in vec2 vUv;
out vec4 fragColor;
void main() {
  float xmu = (vUv.x - 0.5 / 256.0) / (1.0 - 1.0 / 256.0);
  float xr = (vUv.y - 0.5 / 64.0) / (1.0 - 1.0 / 64.0);
  float H = sqrt(ATM_RT * ATM_RT - ATM_RG * ATM_RG);
  float rho = H * xr;
  float r = sqrt(rho * rho + ATM_RG * ATM_RG);
  float dmin = ATM_RT - r, dmax = rho + H;
  float d = dmin + xmu * (dmax - dmin);
  float mu = d == 0.0 ? 1.0 : (H * H - rho * rho - d * d) / (2.0 * r * d);
  mu = clamp(mu, -1.0, 1.0);
  vec3 ro = vec3(0.0, r, 0.0);
  vec3 rd = vec3(sqrt(1.0 - mu * mu), mu, 0.0);
  float tmax = distToTop(r, mu);
  vec3 od = vec3(0.0);
  const int N = 64;
  float dt = tmax / float(N);
  for (int i = 0; i < N; i++) {
    vec3 p = ro + rd * (float(i) + 0.5) * dt;
    od += atmExtinction(length(p) - ATM_RG) * dt;
  }
  fragColor = vec4(exp(-od), 1.0);
}
`;

// Hillaire 2020 multiple-scattering LUT (32x32): isotropic second-order approximation.
export const MS_FRAG = /* glsl */`
precision highp float;
${ATMO_COMMON}
uniform sampler2D uTransLUT;
in vec2 vUv;
out vec4 fragColor;
vec3 T2(float r, float mu) { return texture(uTransLUT, transmittanceUV(clamp(r, ATM_RG + 1.0, ATM_RT - 1.0), mu)).rgb; }
void main() {
  float mu_s = vUv.x * 2.0 - 1.0;
  float r = ATM_RG + vUv.y * (ATM_RT - ATM_RG);
  vec3 ro = vec3(0.0, r, 0.0);
  vec3 sun = vec3(sqrt(max(0.0, 1.0 - mu_s * mu_s)), mu_s, 0.0);
  vec3 lum = vec3(0.0), fms = vec3(0.0);
  const int SQ = 8;
  for (int i = 0; i < SQ; i++) for (int j = 0; j < SQ; j++) {
    float th = ATM_PI * (float(i) + 0.5) / float(SQ);
    float ph = acos(1.0 - 2.0 * (float(j) + 0.5) / float(SQ));
    vec3 rd = vec3(cos(th) * sin(ph), cos(ph), sin(th) * sin(ph));
    vec2 g = raySphere(ro, rd, ATM_RG);
    vec2 a = raySphere(ro, rd, ATM_RT);
    float tmax = (g.x > 0.0) ? g.x : a.y;
    const int N = 20;
    float dt = tmax / float(N);
    vec3 T = vec3(1.0), L = vec3(0.0), F = vec3(0.0);
    for (int k = 0; k < N; k++) {
      vec3 p = ro + rd * (float(k) + 0.5) * dt;
      float pr = length(p); float h = pr - ATM_RG;
      vec3 sc = BETA_R * densR(h) + vec3(BETA_MS * densM(h));
      vec3 ext = atmExtinction(h);
      vec3 st = exp(-ext * dt);
      vec3 sunT = T2(pr, dot(p / pr, sun));
      vec2 gs = raySphere(p, sun, ATM_RG);
      if (gs.x > 0.0) sunT = vec3(0.0);
      vec3 S = sunT * sc / (4.0 * ATM_PI);
      vec3 Sint = (S - S * st) / max(ext, vec3(1e-12));
      L += T * Sint;
      vec3 Fint = (sc - sc * st) / max(ext, vec3(1e-12));
      F += T * Fint;
      T *= st;
    }
    if (g.x > 0.0) {
      vec3 p = ro + rd * g.x; float pr = length(p);
      float mu = clamp(dot(p / pr, sun), 0.0, 1.0);
      L += T * T2(pr, mu) * mu * 0.3 / ATM_PI;
    }
    lum += L / float(SQ * SQ);
    fms += F / float(SQ * SQ);
  }
  fragColor = vec4(lum / (1.0 - fms), 1.0);
}
`;
