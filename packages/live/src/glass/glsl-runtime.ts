import { GLSL } from "../../../video/src/remotion/journey/glsl.ts";

export const HEADER_UNIFORMS = new Set([
  "u_time",
  "u_res",
  "u_progress",
  "u_energy",
  "u_bass",
  "u_mid",
  "u_treble",
  "u_beatPulse",
  "u_onsetPulse",
  "u_audioHit",
  "u_audioSwell",
  "u_audioDrop",
  "u_audioBuild",
  "u_audioDropState",
  "u_audioDisturbance",
  "u_energyFast",
  "u_bassFast",
  "u_midFast",
  "u_trebleFast",
  "u_flux",
  "u_sub",
  "u_kickHit",
  "u_snareHit",
  "u_air",
  "u_downbeatPulse",
  "u_seed",
  "u_palette",
]);

export const CORE_UNIFORMS_GLSL = `uniform float u_time;
uniform vec2  u_res;
uniform float u_progress;
uniform float u_energy;
uniform float u_bass;
uniform float u_mid;
uniform float u_treble;
uniform float u_beatPulse;
uniform float u_onsetPulse;
uniform float u_audioHit;
uniform float u_audioSwell;
uniform float u_audioDrop;
uniform float u_audioBuild;
uniform float u_audioDropState;
uniform float u_audioDisturbance;
uniform float u_energyFast;
uniform float u_bassFast;
uniform float u_midFast;
uniform float u_trebleFast;
uniform float u_flux;
uniform float u_sub;
uniform float u_kickHit;
uniform float u_snareHit;
uniform float u_air;
uniform float u_downbeatPulse;
uniform float u_seed;
uniform vec3  u_palette[4];`;

export const DITHER_HELPERS_GLSL = `float ditherValue(vec2 fragCoord) {
  vec2 p = fract(fragCoord * vec2(0.7548776662, 0.5698402909));
  float n = fract(p.x * p.y * 437.585453);
  return (n - 0.5) / 255.0;
}
vec3 dither8(vec3 col, vec2 uv) {
  return col + ditherValue(uv * u_res);
}`;

export const REPLAY_HEADER = `precision highp float;\n${CORE_UNIFORMS_GLSL}\n\n${DITHER_HELPERS_GLSL}\n\n`;

export const VERT = "attribute vec2 a; void main(){ gl_Position = vec4(a, 0.0, 1.0); }";

export const VERT_GLSL3 =
  "#version 300 es\nin vec2 a; void main(){ gl_Position = vec4(a, 0.0, 1.0); }";

export function buildReplayVertexSource(glsl3 = false): string {
  return glsl3 ? VERT_GLSL3 : VERT;
}

export function bodyUsesDerivatives(body: string): boolean {
  return /\b(?:fwidth|dFdx|dFdy)\s*\(/.test(body);
}

export function buildReplayFragmentSource(
  body: string,
  textureNames: readonly string[],
  options: { glsl3?: boolean; derivatives?: boolean } = {},
): string {
  const glsl3 = options.glsl3 === true;
  const derivatives = options.derivatives ?? bodyUsesDerivatives(body);
  const declaredInBody = new Set(textureNames.filter((n) => bodyDeclaresSampler(body, n)));
  const texDecls = textureUniformDecls(textureNames, declaredInBody);

  const parts: string[] = [];
  if (glsl3) {
    parts.push("#version 300 es");
  } else if (derivatives && !/GL_OES_standard_derivatives/.test(body)) {
    parts.push("#extension GL_OES_standard_derivatives : enable");
  }
  parts.push("precision highp float;");
  parts.push(CORE_UNIFORMS_GLSL);
  if (texDecls.length > 0) {
    parts.push(texDecls.trimEnd());
  }
  if (glsl3) {
    parts.push("out vec4 fragColor;");
  }
  parts.push(DITHER_HELPERS_GLSL);
  return `${parts.join("\n\n")}\n\n${body}`;
}

export const FRAG = `
precision highp float;
uniform vec2 u_res;
uniform float u_time;
uniform float u_bass;
uniform float u_mid;
uniform float u_treble;
uniform float u_energy;
uniform float u_kickHit;
uniform float u_swell;
uniform float u_scene;   // 0..2 continuous — crossfades the three vehicles
uniform float u_holding; // 0..1 — crossfades the whole field toward the holding scene
uniform float u_seed;    // 0..1 normalized finding seed — offsets the world per arrival
uniform vec3 u_palette[4];

${GLSL.hash}
${GLSL.valueNoise}
${GLSL.caustic}
${GLSL.neuroWeb}
${GLSL.noise3}
${GLSL.oklab}
${GLSL.filmGrain}

// Vehicle 0: the caustic wall — refracted light, scale breathes on the swell,
// brightness flinches on the kick (in place — the Motion law survives live).
vec3 sceneCaustic(vec2 p, float t) {
  float c = caustic(p * (2.2 + 0.6 * u_swell), t * 0.22 + 7.0, 3.0, 6);
  float lit = clamp(pow(c * 0.42, 2.2) * (0.35 + 0.55 * u_bass + 0.45 * u_kickHit), 0.0, 0.9);
  return paletteRampOk(lit);
}

// Vehicle 1: the neuro web — filament contrast on the kick, glow on the mids.
vec3 sceneNeuro(vec2 p, float t) {
  float n = neuroWeb(p * 1.4, t * 0.25, 15);
  float lit = clamp(n * n * (0.28 + 0.4 * u_mid + 0.35 * u_kickHit), 0.0, 0.9);
  return paletteRampOk(pow(lit, 1.15 + 0.8 * (1.0 - u_energy)));
}

// Vehicle 2: the fbm3 roil — a field that re-forms in place on the z-phase,
// density gated by the energy envelope, treble sparkles the fine detail.
vec3 sceneRoil(vec2 p, float t) {
  float n = fbm3(vec3(p * 2.4, t * 0.13), 5);
  float ridges = pow(1.0 - abs(2.0 * n - 1.0), 2.6);
  float thr = mix(0.62, 0.42, clamp(u_swell * 0.8 + u_energy * 0.4, 0.0, 1.0));
  float w = 0.14 + u_bass * 0.12 + u_treble * 0.06;
  float fil = smoothstep(thr, thr + w, ridges);
  return paletteRampOk(clamp(fil * (0.4 + 0.35 * u_kickHit + 0.2 * u_energy), 0.0, 0.85));
}

// The canon HOLDING scene. Warm Dark ground + a slow boiling grain-field,
// a beat-clock-only ambient pulse on the swell, and NO gold — the single terminal
// rest state (blackout target, silence target, flash-limiter trip target, key 0).
vec3 sceneHolding(vec2 p, float t) {
  float n = fbm3(vec3(p * 1.5, t * 0.045), 4);
  float boil = 0.028 + 0.06 * u_swell * (0.5 + 0.5 * n);
  vec3 g = u_palette[0];
  return g + vec3(boil, boil * 0.82, boil * 0.68);
}

void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / u_res.y;
  p += vec2(u_seed * 7.0, u_seed * 11.0);
  float t = u_time + u_seed * 40.0;

  float s = u_scene;
  float w0 = clamp(1.0 - abs(s - 0.0), 0.0, 1.0);
  float w1 = clamp(1.0 - abs(s - 1.0), 0.0, 1.0);
  float w2 = clamp(1.0 - abs(s - 2.0), 0.0, 1.0);
  w0 += clamp(1.0 - abs(s - 3.0), 0.0, 1.0);

  vec3 col = vec3(0.0);
  if (w0 > 0.001) col += w0 * sceneCaustic(p, t);
  if (w1 > 0.001) col += w1 * sceneNeuro(p, t);
  if (w2 > 0.001) col += w2 * sceneRoil(p, t);

  if (u_holding > 0.001) col = mix(col, sceneHolding(p, t), u_holding);

  // RAIL 1 — Warm Dark output clamp.
  col = min(col, vec3(0.92));
  // RAIL 2 — the Light-Years grade: a gentle emulsion boil, grain floor always present.
  col = filmGrain(col, uv, u_time, 0.05);
  gl_FragColor = vec4(col, 1.0);
}
`;

export const BLOOM_BRIGHT_FRAG = `precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_res;
uniform float u_threshold;
void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  vec3 c = texture2D(u_tex, uv).rgb;
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  float k = smoothstep(u_threshold, u_threshold + 0.25, l);
  gl_FragColor = vec4(c * k, 1.0);
}`;

export const BLOOM_BLUR_FRAG = `precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_res;
uniform vec2 u_dir;
void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  vec2 px = u_dir / u_res;
  vec3 sum = texture2D(u_tex, uv).rgb * 0.227027;
  sum += texture2D(u_tex, uv + px * 1.3846).rgb * 0.316216;
  sum += texture2D(u_tex, uv - px * 1.3846).rgb * 0.316216;
  sum += texture2D(u_tex, uv + px * 3.2307).rgb * 0.070270;
  sum += texture2D(u_tex, uv - px * 3.2307).rgb * 0.070270;
  gl_FragColor = vec4(sum, 1.0);
}`;

export const BLOOM_COMPOSITE_FRAG = `precision highp float;
uniform sampler2D u_scene;
uniform sampler2D u_bloom;
uniform vec2 u_res;
uniform float u_intensity;
void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  vec4 scene = texture2D(u_scene, uv);
  vec3 bloom = texture2D(u_bloom, uv).rgb;
  gl_FragColor = vec4(scene.rgb + bloom * u_intensity, scene.a);
}`;

export const BLIT_FRAG = `precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_res;
void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  gl_FragColor = texture2D(u_tex, uv);
}`;

export const FINAL_BLIT_FRAG = `precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_res;
uniform float u_gain;
vec3 srgbToLinear(vec3 c) {
  vec3 lo = c / 12.92;
  vec3 hi = pow(max((c + 0.055) / 1.055, vec3(0.0)), vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), c));
}
vec3 linearToSrgb(vec3 l) {
  vec3 c = clamp(l, 0.0, 1.0);
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}
void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  vec4 texel = texture2D(u_tex, uv);
  if (u_gain >= 0.9999) {
    gl_FragColor = texel;
    return;
  }
  vec3 lin = srgbToLinear(clamp(texel.rgb, 0.0, 1.0)) * clamp(u_gain, 0.0, 1.0);
  gl_FragColor = vec4(linearToSrgb(lin), texel.a);
}`;

export type BloomConfig = { threshold: number; intensity: number; radius: number };
export const DEFAULT_BLOOM: BloomConfig = { intensity: 0.35, radius: 1, threshold: 0.78 };

const byTextureName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function assignTextureUnits(names: readonly string[]): Record<string, number> {
  const units: Record<string, number> = {};
  [...names].sort(byTextureName).forEach((name, index) => {
    units[name] = index;
  });
  return units;
}

export function textureUniformDecls(
  names: readonly string[],
  declaredInBody: ReadonlySet<string> = new Set(),
): string {
  const lines: string[] = [];
  for (const name of [...names].sort(byTextureName)) {
    if (declaredInBody.has(name)) {
      continue;
    }
    lines.push(`uniform sampler2D ${name};`);
    lines.push(`uniform float ${name}AspectRatio;`);
  }
  return lines.length > 0 ? lines.join("\n") + "\n" : "";
}

export function bodyDeclaresSampler(body: string, name: string): boolean {
  return new RegExp(`\\buniform\\s+sampler2D\\s+${name.replace(/\$/g, "\\$")}\\b`).test(body);
}
