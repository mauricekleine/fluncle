import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { lintComposition } from "./lint-composition";

const bug1 = lintComposition("  float drift = u_audioSwell * 0.10;");
assert.equal(bug1.length, 1, "audio drift with no constant base must flag");
assert.equal(bug1[0].reason, "no-constant-base", "bug1 reason = no-constant-base");

const bug2 = lintComposition("  drift = sec * 0.85 + swell * 1.4 + drop * 0.5;");
assert.equal(bug2.length, 1, "audio coeff >= clock coeff must flag");
assert.equal(bug2[0].reason, "audio-exceeds-clock", "bug2 reason = audio-exceeds-clock");

const clean1 = lintComposition(
  ["  vec2 p = P + travelDir * (u_time * 0.05);", "  float warpAmp = 0.12 + 0.16 * u_mid;"].join(
    "\n",
  ),
);
assert.equal(clean1.length, 0, "audio-free clock drift + audio on internal warpAmp is clean");

const clean2 = lintComposition(
  "  flow = radius * 3.0 - u_time * 0.85 - u_rise * 1.4 - u_audioSwell * 0.6;",
);
assert.equal(clean2.length, 0, "audio coeff under the clock coeff is allowed");

const commented = lintComposition("  // float drift = u_audioSwell * 0.10;");
assert.equal(commented.length, 0, "a commented-out term is ignored");

const laundered = lintComposition(
  [
    "  <ShaderLayer",
    "    uniforms={{ u_flowBend: audioRx.swell, u_grainAmt: audioRx.treble }}",
    "  />",
    "  // ...inside the GLSL...",
    "  float t = u_time + u_flowBend * 1.1;",
    "  vec2 p = P + travelDir * t;",
  ].join("\n"),
);
assert.ok(laundered.length >= 1, "a laundered audio phase driving coordinates must flag");
assert.ok(
  laundered.some((f) => f.reason === "audio-tainted-phase"),
  "the laundering is caught as an audio-tainted-phase",
);
assert.ok(
  laundered.some((f) => f.audioTokens.includes("u_flowBend")),
  "the renamed uniform u_flowBend is recognised as an audio token",
);

const launderedDirect = lintComposition(
  [
    "  const audioRx = useAudioReactivity(audio);",
    "  uniforms={{ u_flowBend: audioRx.swell }}",
    "  drift = sec * 0.5 + u_flowBend * 1.2;",
  ].join("\n"),
);
assert.ok(
  launderedDirect.some((f) => f.reason === "audio-exceeds-clock"),
  "a renamed audio uniform over the clock on a drift term must flag",
);

const launderedClean = lintComposition(
  [
    "  uniforms={{ u_flowBend: audioRx.swell }}",
    "  float t = u_time * 1.0 + u_flowBend * 0.4;",
    "  vec2 p = P + travelDir * t;",
    "  float warpAmp = 0.12 + 0.16 * u_flowBend;",
  ].join("\n"),
);
assert.equal(
  launderedClean.length,
  0,
  "a dominated audio bend on the phase + audio on an internal knob is clean",
);

console.log(
  `motion-lint: bug1=${bug1[0].reason} bug2=${bug2[0].reason} clean1=${clean1.length} clean2=${clean2.length} commented=${commented.length} laundered=${laundered.length}(${laundered.map((f) => f.reason).join(",")}) launderedDirect=${launderedDirect.length} launderedClean=${launderedClean.length}`,
);
console.log(
  "✓ motion-lint: flags no-constant-base + audio-exceeds-clock + laundered audio-tainted-phase (uniform-bag rename); passes the audio-free clock, the dominant-base bend, and a dominated laundered phase",
);

const zeroClockLocal = lintComposition(
  ["void main() {", "  float off = u_bass * 2.0;", "  uv += off;", "}"].join("\n"),
);
assert.ok(zeroClockLocal.length >= 1, "zero-clock audio local feeding uv += off must be flagged");

const twoHopTaint = lintComposition(
  [
    "void main() {",
    "  float a = u_kickHit * 1.5;",
    "  float b = a * 0.8;",
    "  p.x -= b;",
    "}",
  ].join("\n"),
);
assert.ok(twoHopTaint.length >= 1, "2-hop transitive audio taint into p.x -= b must be flagged");

const multilineStmt = lintComposition(
  ["void main() {", "  uv", "    +=", "    vec2(u_bass * 0.5, 0.0);", "}"].join("\n"),
);
assert.ok(multilineStmt.length >= 1, "Prettier-wrapped multi-line translation must be flagged");

const blockCommented = lintComposition("/* float drift = u_audioSwell * 2.0; */\nfloat x = 1.0;");
assert.equal(blockCommented.length, 0, "block-commented audio drift must be ignored");

const inlineSampling = lintComposition("void main() { float n = fbm(p + u_bass * 0.5, 4); }");
assert.ok(inlineSampling.length >= 1, "inline audio offset in fbm(p + u_bass) must be flagged");

for (const [label, stmt] of [
  ["x component of a nested vec2 in fbm", "float n = fbm(p + vec2(u_bass * 0.5, 0.0), 4);"],
  ["y component of a nested vec2 in fbm", "float n = fbm(p + vec2(0.0, u_bass * 0.5), 4);"],
  [
    "y component of a nested vec2 in texture",
    "vec4 c = texture(u_tex, uv + vec2(0.0, u_bass * 0.5));",
  ],
  [
    "a nested offset after an earlier call in the statement",
    "float n = fbm(q, 2) * fbm(p + vec2(0.0, u_bass * 0.5), 4);",
  ],
] as const) {
  assert.ok(
    lintComposition(`void main() { ${stmt} }`).length >= 1,
    `inline audio offset must be flagged: ${label}`,
  );
}

for (const [label, stmt] of [
  [
    "audio scaling the sample, not its coordinate",
    "float n = fbm(p + vec2(0.0, 1.0), 4) * u_bass;",
  ],
  ["audio in the octave argument", "float n = fbm(p + vec2(0.0, u_time * 0.5), 4 + int(u_bass));"],
] as const) {
  assert.equal(
    lintComposition(`void main() { ${stmt} }`).length,
    0,
    `audio outside the sampling coordinate must stay clean: ${label}`,
  );
}

for (const [label, body] of [
  ["a translation", ["float amount = u_time * 0.1 + u_bass * 0.9;", "p += vec2(amount, 0.0);"]],
  [
    "a directed offset",
    ["float amount = u_time * 0.1 + u_bass * 0.9;", "vec2 q = p + dir * amount;"],
  ],
  [
    "an offset beside a scale",
    ["float pulse = u_time * 0.1 + u_bass * 0.9;", "vec2 q = p * 1.2 + vec2(pulse, 0.0);"],
  ],
  [
    "a sampling offset",
    ["float amount = u_time * 0.1 + u_bass * 0.9;", "float n = fbm(p + vec2(0.0, amount), 4);"],
  ],
] as const) {
  assert.ok(
    lintComposition(["void main() {", ...body, "}"].join("\n")).some(
      (f) => f.reason === "audio-tainted-phase" || f.reason === "audio-exceeds-clock",
    ),
    `an audio-tainted material-named local that moves coordinates must flag: ${label}`,
  );
}

for (const [label, body] of [
  ["a zoom", ["float scale = 1.0 + u_bass * 0.3;", "vec2 q = p * scale;"]],
  ["a centred zoom", ["float scale = 1.0 + u_bass * 0.3;", "uv = (uv - 0.5) * scale + 0.5;"]],
  [
    "a scaled sample",
    ["float scale = 1.0 + u_bass * 0.3;", "float n = fbm(p * scale + vec2(0.0, u_time * 0.1), 4);"],
  ],
  ["a width threshold", ["float width = 0.02 + u_bass * 0.05;", "float d = abs(p.x) - width;"]],
] as const) {
  assert.equal(
    lintComposition(["void main() {", ...body, "}"].join("\n")).length,
    0,
    `an audio-driven material local used in place must stay clean: ${label}`,
  );
}

const flowBendNotClock = lintComposition(
  "void main() { float drift = u_flowBend * 1.0 + u_bass * 0.5; }",
);
assert.ok(
  flowBendNotClock.some((f) => f.reason === "no-constant-base"),
  "u_flowBend must not be whitelisted as a constant clock",
);

const mixedTsxBad = [
  'import { ShaderLayer, useAudioReactivity } from "../cosmos";',
  "const FRAGMENT = `",
  "uniform float u_shift;",
  "void main() {",
  "  vec2 uv = gl_FragCoord.xy / u_res;",
  "  vec2 p = uv + vec2(u_shift, 0.0);",
  "  gl_FragColor = vec4(p, 0.0, 1.0);",
  "}",
  "`;",
  "export const Demo = ({ audio, frame, fps }: any) => {",
  "  const sec = frame / fps;",
  "  const { swell } = useAudioReactivity(audio);",
  "  const drift = sec * 0.1 + swell * 1.5;",
  "  return <ShaderLayer fragmentShader={FRAGMENT} uniforms={{ u_shift: drift }} />;",
  "};",
].join("\n");

const mixedBadFindings = lintComposition(mixedTsxBad);
assert.ok(
  mixedBadFindings.some((f) => f.reason === "audio-exceeds-clock"),
  "mixed TSX fixture with void main template must still flag JS const drift = sec * 0.1 + swell * 1.5",
);
assert.equal(
  mixedBadFindings.find((f) => f.reason === "audio-exceeds-clock")?.line,
  13,
  "JS finding line number must remain exact in a mixed TSX file",
);

const mixedTsxClean = [
  'import { ShaderLayer, useAudioReactivity } from "../cosmos";',
  "const FRAGMENT = `",
  "uniform float u_shift;",
  "void main() {",
  "  vec2 uv = gl_FragCoord.xy / u_res;",
  "  vec2 p = uv + vec2(u_shift, 0.0);",
  "  float glow = 0.2 + 0.5 * u_bass;",
  "  gl_FragColor = vec4(p * glow, 0.0, 1.0);",
  "}",
  "`;",
  "export const Demo = ({ audio, frame, fps }: any) => {",
  "  const sec = frame / fps;",
  "  const { swell } = useAudioReactivity(audio);",
  "  const drift = sec * 1.0 + swell * 0.1;",
  "  return <ShaderLayer fragmentShader={FRAGMENT} uniforms={{ u_shift: drift }} />;",
  "};",
].join("\n");

assert.equal(
  lintComposition(mixedTsxClean).length,
  0,
  "mixed TSX fixture with clock-dominated JS drift and clean GLSL must pass",
);

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "fluncle-lint-comp-"));
try {
  const badPath = path.join(tmpDir, "mixed-bad.tsx");
  writeFileSync(badPath, mixedTsxBad, "utf8");
  const cliBad = spawnSync(
    "bun",
    [path.join(import.meta.dirname, "lint-composition.ts"), badPath, "--json"],
    { encoding: "utf8" },
  );
  assert.equal(cliBad.status, 1, "lint-composition --json must exit 1 on mixed TSX violation");
  const parsedBad = JSON.parse(cliBad.stdout) as {
    pass: boolean;
    findings: Array<{ reason: string }>;
  };
  assert.equal(parsedBad.pass, false, "CLI JSON pass must be false");
  assert.ok(
    parsedBad.findings.some((f) => f.reason === "audio-exceeds-clock"),
    "CLI JSON findings must report audio-exceeds-clock",
  );

  const cleanPath = path.join(tmpDir, "mixed-clean.tsx");
  writeFileSync(cleanPath, mixedTsxClean, "utf8");
  const cliClean = spawnSync(
    "bun",
    [path.join(import.meta.dirname, "lint-composition.ts"), cleanPath, "--json"],
    { encoding: "utf8" },
  );
  assert.equal(cliClean.status, 0, "lint-composition --json must exit 0 on clean mixed TSX");
} finally {
  rmSync(tmpDir, { force: true, recursive: true });
}
