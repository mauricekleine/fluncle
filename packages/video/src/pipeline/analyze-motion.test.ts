import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  computeBeatState,
  computeHit,
  computeOnsetPulse,
  DEFAULT_BEAT_DECAY,
  DEFAULT_HIT_ONSET_WINDOW_MS,
} from "../remotion/hooks/audio-signals";
import { type CosmosAudio, type EnergySample } from "../remotion/types";

import { type RgbFrames } from "./frames";
import { type RenderIntent, RENDER_INTENT_SCHEMA } from "./intent";
import {
  analyzeMotion,
  ARC_PRESENCE_STRIKING,
  checkIntent,
  scoreArc,
  scoreBeatReactivity,
  scoreCoupling,
  scoreFlashSafety,
  scoreSeam,
} from "./analyze-motion";

const FPS = 30;
const FW = 64;
const FH = 114;
const PIX = FW * FH;

const grayFrame = (v: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let p = 0; p < PIX; p++) {
    f[p * 3] = v;
    f[p * 3 + 1] = v;
    f[p * 3 + 2] = v;
  }
  return f;
};

const speckle = (x: number, t: number, amp: number): number => {
  const h = ((x * 374761393) ^ (Math.floor(t / 1.25) * 668265263)) >>> 0;
  return ((h % 1000) / 1000 - 0.5) * amp;
};

const clamp8 = (v: number): number => Math.max(0, Math.min(255, v));

const grainFrame = (base: number, t: number, amp: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let p = 0; p < PIX; p++) {
    const v = clamp8(base + speckle(p, t, amp));
    f[p * 3] = v;
    f[p * 3 + 1] = v;
    f[p * 3 + 2] = v;
  }
  return f;
};

const grainFlashFrame = (v: number, t: number, amp: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let p = 0; p < PIX; p++) {
    const val = clamp8(v + speckle(p, t, amp));
    f[p * 3] = val;
    f[p * 3 + 1] = val;
    f[p * 3 + 2] = val;
  }
  return f;
};

const quadrantFrame = (vHot: number, vRest: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      const inQuad = x < FW / 2 && y < FH / 2;
      const v = inQuad ? vHot : vRest;
      const idx = (y * FW + x) * 3;
      f[idx] = v;
      f[idx + 1] = v;
      f[idx + 2] = v;
    }
  }
  return f;
};

const rgbFrame = (r: number, g: number, b: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let p = 0; p < PIX; p++) {
    f[p * 3] = r;
    f[p * 3 + 1] = g;
    f[p * 3 + 2] = b;
  }
  return f;
};

const wrapRgb = (frames: Float32Array[]): RgbFrames => ({
  fps: FPS,
  frames,
  height: FH,
  width: FW,
});

const FRAMES = 150;

const HOT = 243;
const COLD = 90;

const strobe = wrapRgb(
  Array.from({ length: FRAMES }, (_, t) => grayFrame(Math.floor(t / 3) % 2 === 0 ? HOT : COLD)),
);
const strobeR = scoreFlashSafety(strobe);
assert.equal(strobeR.unsafe, true, "a full-field strobe must be UNSAFE");
assert.equal(strobeR.verdict, "unsafe", "strobe verdict unsafe");
assert.ok(strobeR.maxGeneralFlashesPerSec > 3, "strobe has >3 general flashes/sec");

const grain = wrapRgb(Array.from({ length: FRAMES }, (_, t) => grainFrame(60, t, 80)));
const grainFlashResult = scoreFlashSafety(grain);
assert.equal(grainFlashResult.unsafe, false, "boiling grain over a static field must be SAFE");

const fastFlashInGrain = wrapRgb(
  Array.from({ length: FRAMES }, (_, t) =>
    grainFlashFrame(Math.floor(t / 3) % 2 === 0 ? HOT : COLD, t, 40),
  ),
);
const fastFlashR = scoreFlashSafety(fastFlashInGrain);
assert.equal(fastFlashR.unsafe, true, "a real coherent flash buried in grain must be UNSAFE");

const quadStrobe = wrapRgb(
  Array.from({ length: FRAMES }, (_, t) =>
    Math.floor(t / 3) % 2 === 0 ? quadrantFrame(HOT, 30) : quadrantFrame(COLD, 30),
  ),
);
const quadR = scoreFlashSafety(quadStrobe);
assert.equal(
  quadR.unsafe,
  true,
  "a localized quadrant strobe must be UNSAFE (sliding-window rule)",
);
assert.ok(quadR.worstWindowArea >= 0.25, "the quadrant fills ≥25% of a 10° window");

const redStrobe = wrapRgb(
  Array.from({ length: FRAMES }, (_, t) =>
    Math.floor(t / 3) % 2 === 0 ? rgbFrame(255, 0, 0) : rgbFrame(20, 20, 20),
  ),
);
const redR = scoreFlashSafety(redStrobe);
assert.ok(redR.maxRedFlashesPerSec > 3, "the red branch must fire on a saturated-red strobe");
assert.equal(redR.unsafe, true, "a red strobe must be UNSAFE");

console.log(
  `flash: strobe=${strobeR.verdict} grain=${grainFlashResult.verdict} fastInGrain=${fastFlashR.verdict} quad=${quadR.verdict}(area ${(quadR.worstWindowArea * 100).toFixed(0)}%) red=${redR.verdict}(red ${redR.maxRedFlashesPerSec}/s)`,
);

const N = 300;
const DELTA_LEN = N;

const makeCurve = (durationMs: number, value: (ms: number) => number): EnergySample[] => {
  const samples: EnergySample[] = [];
  for (let ms = 0; ms <= durationMs; ms += 50) {
    samples.push({ energy: value(ms), timeMs: ms });
  }
  return samples;
};

const clipMs = (DELTA_LEN / FPS) * 1000;

const pulsingCurve = makeCurve(clipMs, (ms) => 0.5 + 0.5 * Math.sin((2 * Math.PI * ms) / 1000));

const flatCurve = makeCurve(clipMs, () => 0.5);

const loudPulsing = makeCurve(clipMs, (ms) => 0.7 + 0.3 * Math.sin((2 * Math.PI * ms) / 1000));

const audioFrom = (
  energy: EnergySample[],
  opts: { raw?: { bass: number; mid: number; treble: number } } = {},
): CosmosAudio => ({
  bassCurve: energy,
  beatGrid: [],
  bpm: 174,
  durationMs: clipMs,
  energyCurve: energy,
  file: "synthetic.wav",
  fluxCurve: energy,
  midCurve: energy,
  onsets: [],
  rawDynamicsHint: opts.raw,
  startMs: 0,
  trebleCurve: energy,
});

const trackingDelta = (curve: EnergySample[], lag: number): number[] => {
  const out: number[] = [];
  for (let f = 0; f < DELTA_LEN; f++) {
    const ms = ((f - lag) / FPS) * 1000;

    let v = curve[0]?.energy ?? 0;
    if (ms > 0) {
      const idx = Math.min(curve.length - 1, Math.round(ms / 50));
      v = curve[idx]?.energy ?? v;
    }
    out.push(0.01 + 0.05 * v);
  }
  return out;
};

const aliveDelta = trackingDelta(pulsingCurve, 4);
const aliveCoupling = scoreCoupling({
  audio: audioFrom(pulsingCurve, { raw: { bass: 3, mid: 3, treble: 3 } }),
  delta: aliveDelta,
  fps: FPS,
  intent: null,
});
assert.equal(aliveCoupling.verdict, "alive", "drift tracking a dynamic curve must be ALIVE");
assert.ok(aliveCoupling.couplingPercentile >= 95, "alive coupling clears the 95th null percentile");
assert.equal(aliveCoupling.intentDeclaredBand, null, "no intent → intentDeclaredBand null");

const flatDelta = trackingDelta(pulsingCurve, 4);
const flatAudio = audioFrom(flatCurve, { raw: { bass: 1.1, mid: 1.1, treble: 1.1 } });
const flatCoupling = scoreCoupling({
  audio: flatAudio,
  delta: flatDelta,
  fps: FPS,
  intent: null,
});
assert.equal(flatCoupling.verdict, "dead", "drift against a flat curve must be DEAD");
assert.equal(flatCoupling.attribution.attributedLayer, 1, "flat curve → Layer-1 attribution");

const constantDelta = Array.from({ length: DELTA_LEN }, () => 0.03);

for (let f = 0; f < DELTA_LEN; f++) {
  constantDelta[f] += (0.0001 * (((f * 2654435761) >>> 0) % 1000)) / 1000;
}
const ignoreCoupling = scoreCoupling({
  audio: audioFrom(pulsingCurve, { raw: { bass: 4, mid: 4, treble: 4 } }),
  delta: constantDelta,
  fps: FPS,
  intent: null,
});
assert.equal(
  ignoreCoupling.verdict,
  "dead",
  "constant drift ignoring a dynamic curve must be DEAD",
);
assert.equal(ignoreCoupling.attribution.attributedLayer, 2, "dynamic curve ignored → Layer-2");

const noiseRng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
let aliveCount = 0;
const TRIALS = 30;
for (let trial = 0; trial < TRIALS; trial++) {
  const rngD = noiseRng(1000 + trial);
  const rngC = noiseRng(50000 + trial);
  const noiseDelta = Array.from({ length: DELTA_LEN }, () => rngD());
  const noiseCurve = makeCurve(clipMs, () => rngC());
  const r = scoreCoupling({
    audio: audioFrom(noiseCurve, { raw: { bass: 2, mid: 2, treble: 2 } }),
    delta: noiseDelta,
    fps: FPS,
    intent: null,
  });
  if (r.verdict === "alive") {
    aliveCount += 1;
  }
}
const fpRate = aliveCount / TRIALS;
assert.ok(
  fpRate <= 0.2,
  `the corrected null-based estimator must bound the noise FP rate (≤20%); got ${(fpRate * 100).toFixed(0)}% over ${TRIALS} trials`,
);

console.log(
  `coupling: alive=${aliveCoupling.coupling.toFixed(2)}(P${aliveCoupling.couplingPercentile.toFixed(0)}) flat=${flatCoupling.verdict}(L${flatCoupling.attribution.attributedLayer}) ignore=${ignoreCoupling.verdict}(L${ignoreCoupling.attribution.attributedLayer}) noiseFP=${(fpRate * 100).toFixed(0)}%`,
);

const dzCoupling = scoreCoupling({
  audio: audioFrom(loudPulsing, { raw: { bass: 4, mid: 4, treble: 4 } }),
  delta: constantDelta,
  fps: FPS,
  intent: null,
});
assert.ok(
  dzCoupling.deadZones.length > 0,
  "energetic audio + flat motion must surface a dead zone",
);

const intentAt = (dropMs: number): RenderIntent => ({
  arcSource: "energyCurve",
  bindings: [
    { axis: "warpAmp", band: "energy", element: "filaments", intendedStrength: "strong" },
    { axis: "brightness", band: "swell", element: "glow", intendedStrength: "subtle" },
    { axis: "grain", band: "treble", element: "texture", intendedStrength: "subtle" },
  ],
  climax: { atMs: dropMs, colour: "amber", form: "bloom" },
  concept: "test",
  dropMs,
  logId: "004.9.9Z",
  motionModel: "constant-drift",
  register: "abstract",
  schema: RENDER_INTENT_SCHEMA,
  textureFamily: "nebula",
  trackId: "test",
  vehicle: "voronoi",
});

const DROP_MS = 5000;
const dropFrame = Math.round((DROP_MS / 1000) * FPS);
const dropDelta = Array.from({ length: DELTA_LEN }, (_, f) => {
  const distance = Math.abs(f - dropFrame);
  return distance < 5 ? 0.2 : 0.02;
});
const meanLBurst = Array.from({ length: DELTA_LEN + 1 }, (_, f) => {
  const distance = Math.abs(f - dropFrame);
  return distance < 5 ? 0.9 : 0.3;
});

const dropAudio = audioFrom(pulsingCurve, { raw: { bass: 3, mid: 3, treble: 3 } });

const dropIntentR = checkIntent({
  audio: dropAudio,
  delta: dropDelta,
  fps: FPS,
  intent: intentAt(DROP_MS),
  meanL: meanLBurst,
});
assert.equal(dropIntentR.drop.pass, true, "a real spike at the declared drop must pass");
assert.ok(
  dropIntentR.arcPeakAlignmentMs < 500,
  `the actual peak should align with the declared drop (got ${dropIntentR.arcPeakAlignmentMs}ms)`,
);
assert.equal(dropIntentR.translationTripwire.pass, true, "no translation binding → tripwire ok");
assert.equal(dropIntentR.axisCoverage.pass, true, "structural+light+texture covered");

const misPinnedR = checkIntent({
  audio: dropAudio,
  delta: dropDelta,
  fps: FPS,
  intent: intentAt(9000),
  meanL: meanLBurst,
});
assert.ok(
  misPinnedR.arcPeakAlignmentMs > 1500,
  `a mis-pinned drop must flag a large arc gap (got ${misPinnedR.arcPeakAlignmentMs}ms)`,
);

const tripwireIntent: RenderIntent = {
  ...intentAt(DROP_MS),
  bindings: [
    { axis: "translation", band: "bassFast", element: "drift", intendedStrength: "strong" },
  ],
};
const tripwireR = checkIntent({
  audio: dropAudio,
  delta: dropDelta,
  fps: FPS,
  intent: tripwireIntent,
  meanL: meanLBurst,
});
assert.equal(
  tripwireR.translationTripwire.pass,
  false,
  "a fast band on translation must trip the tripwire",
);
assert.equal(
  tripwireR.axisCoverage.pass,
  false,
  "a single motion binding misses the coverage groups",
);

console.log(
  `intent: drop=${dropIntentR.drop.pass}(align ${dropIntentR.arcPeakAlignmentMs}ms) misPinned align=${misPinnedR.arcPeakAlignmentMs}ms tripwire=${tripwireR.translationTripwire.pass}`,
);

console.log(
  "✓ analyze-motion: flash gate catches strobe/quadrant/red/flash-in-grain & spares grain; coupling alive/dead+attribution & null-bounded FP; intent drop/tripwire/coverage",
);

const beatGridMs: number[] = [];
for (let ms = 0; ms < clipMs; ms += 343) {
  beatGridMs.push(ms);
}
const beatFrameSet = new Set(beatGridMs.map((ms) => Math.round((ms / 1000) * FPS)));
const beatAudio = { ...audioFrom(flatCurve), beatGrid: beatGridMs };
const flatMeanL = Array.from({ length: DELTA_LEN + 1 }, () => 0.5);

const reactiveDelta = Array.from({ length: DELTA_LEN }, (_, f) =>
  beatFrameSet.has(f) || beatFrameSet.has(f - 1) ? 0.25 : 0.02,
);
const reactiveR = scoreBeatReactivity({
  audio: beatAudio,
  delta: reactiveDelta,
  fps: FPS,
  intent: null,
  meanL: flatMeanL,
});
assert.ok(reactiveR.beatGridCoupling > 0.2, "on-beat spikes must give positive beat-grid coupling");
assert.ok(reactiveR.beatPercentile >= 80, "on-beat reactivity must clear the phase-shuffle null");
assert.notEqual(reactiveR.verdict, "dead", "an on-beat-reacting clip must not read dead");

const deadReactDelta = Array.from({ length: DELTA_LEN }, () => 0.05);
const deadReactR = scoreBeatReactivity({
  audio: beatAudio,
  delta: deadReactDelta,
  fps: FPS,
  intent: null,
  meanL: flatMeanL,
});
assert.equal(deadReactR.verdict, "dead", "a flat delta must read dead");
assert.ok(Math.abs(deadReactR.beatGridCoupling) < 0.05, "a flat delta has ~0 beat-grid coupling");

const arcIntent: RenderIntent = {
  arcSource: "energyCurve",
  bindings: [],
  climax: { atMs: 5000, colour: "x", form: "x" },
  concept: "x",
  dropMs: 5000,
  logId: null,
  motionModel: "constant-drift",
  register: "abstract",
  schema: RENDER_INTENT_SCHEMA,
  textureFamily: "nebula",
  trackId: "x",
  vehicle: "x",
};
const arcDelta = Array.from({ length: DELTA_LEN }, (_, f) => (f < 150 ? 0.03 : 0.18));
const arcMeanL = Array.from({ length: DELTA_LEN + 1 }, (_, f) => (f < 150 ? 0.3 : 0.6));
const arcR = scoreBeatReactivity({
  audio: beatAudio,
  delta: arcDelta,
  fps: FPS,
  intent: arcIntent,
  meanL: arcMeanL,
});
assert.ok(arcR.arcScore > 0.2, "a calm->vibrant character shift must give a positive arc score");
assert.equal(arcR.dropSource, "intent", "arc uses the intent dropMs when present");

console.log(
  `beat-reactivity: reactive bgc=${reactiveR.beatGridCoupling}(P${reactiveR.beatPercentile},${reactiveR.verdict}) dead=${deadReactR.verdict}(${deadReactR.beatGridCoupling}) arc=${arcR.arcScore}`,
);
console.log(
  "✓ beat-grid reactivity: on-beat spikes read reactive, flat reads dead, calm→vibrant scores an arc",
);

const ARC_FRAMES = 200;

const arcBandFrame = (t: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  const bandY = Math.floor((t / ARC_FRAMES) * FH);
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      const v = Math.abs(y - bandY) < 10 ? 220 : 40;
      const idx = (y * FW + x) * 3;
      f[idx] = v;
      f[idx + 1] = v;
      f[idx + 2] = v;
    }
  }
  return f;
};
const arcEvolving = wrapRgb(Array.from({ length: ARC_FRAMES }, (_, t) => arcBandFrame(t)));
const evolvingArc = scoreArc({ fps: FPS, intent: null, rgb: arcEvolving });
assert.equal(evolvingArc.verdict, "evolving", "a sweeping structural band must read EVOLVING");
assert.equal(evolvingArc.dead, false, "an evolving clip is not dead");
assert.ok(
  evolvingArc.wholeClipChange >= evolvingArc.floor,
  `evolving change must clear the floor (got ${evolvingArc.wholeClipChange.toFixed(3)} vs ${evolvingArc.floor})`,
);

const arcStaticBars = (t: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      const bar = Math.floor(x / 8) % 2 === 0;
      const v = clamp8((bar ? 180 : 40) + speckle(y * FW + x, t, 30));
      const idx = (y * FW + x) * 3;
      f[idx] = v;
      f[idx + 1] = v;
      f[idx + 2] = v;
    }
  }
  return f;
};
const arcDeadStrip = wrapRgb(Array.from({ length: ARC_FRAMES }, (_, t) => arcStaticBars(t)));
const deadArc = scoreArc({ fps: FPS, intent: null, rgb: arcDeadStrip });
assert.equal(deadArc.dead, true, "frozen bars under grain must read DEAD (the laundering guard)");
assert.equal(deadArc.verdict, "dead", "dead verdict on a frozen structure");
assert.ok(
  deadArc.wholeClipChange < deadArc.floor,
  `dead change must sit below the floor (got ${deadArc.wholeClipChange.toFixed(3)})`,
);

assert.ok(
  deadArc.bestWindowChange < deadArc.regionFloor,
  `a frozen clip must fail the best-window read too (got ${deadArc.bestWindowChange.toFixed(3)} vs region ${deadArc.regionFloor})`,
);

const arcRevealFrame = (t: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  const prog = t / ARC_FRAMES;
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      let v = clamp8(30 + speckle(y * FW + x, t, 6));
      if (x >= 40 && y >= 70) {
        const sx = 44 + Math.floor(prog * 14);
        if (Math.abs(x - sx) < 5 && prog > 0.15) {
          v = clamp8(210 + speckle(y * FW + x, t, 6));
        }
      }
      const idx = (y * FW + x) * 3;
      f[idx] = v;
      f[idx + 1] = v;
      f[idx + 2] = v;
    }
  }
  return f;
};
const arcReveal = wrapRgb(Array.from({ length: ARC_FRAMES }, (_, t) => arcRevealFrame(t)));
const revealArc = scoreArc({ fps: FPS, intent: null, rgb: arcReveal });
assert.ok(
  revealArc.wholeClipChange < revealArc.floor,
  `the reveal's WHOLE-frame mean must sit below the floor — the change is concentrated (got ${revealArc.wholeClipChange.toFixed(3)})`,
);
assert.ok(
  revealArc.bestWindowChange >= revealArc.regionFloor,
  `a concentrated subject-reveal must clear the regional floor (got ${revealArc.bestWindowChange.toFixed(3)} vs region ${revealArc.regionFloor})`,
);
assert.equal(
  revealArc.dead,
  false,
  "a subject revealing in part of the frame must NOT read as dead (best-window rescues it)",
);
assert.equal(revealArc.verdict, "evolving", "the reveal reads evolving via the subregion read");

const arcQuietRevealFrame = (t: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  const prog = t / ARC_FRAMES;
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      let v = clamp8(30 + speckle(y * FW + x, t, 6));
      if (x >= 40 && y >= 70) {
        const sx = 44 + Math.floor(prog * 14);
        if (Math.abs(x - sx) < 4 && prog > 0.15) {
          v = clamp8(125 + speckle(y * FW + x, t, 6));
        }
      }
      const idx = (y * FW + x) * 3;
      f[idx] = v;
      f[idx + 1] = v;
      f[idx + 2] = v;
    }
  }
  return f;
};
const arcQuietReveal = wrapRgb(
  Array.from({ length: ARC_FRAMES }, (_, t) => arcQuietRevealFrame(t)),
);

const quietBare = scoreArc({ fps: FPS, intent: null, rgb: arcQuietReveal });
assert.ok(
  quietBare.wholeClipChange < quietBare.floor,
  `presence-quiet: whole-frame mean must sit below the floor (got ${quietBare.wholeClipChange.toFixed(3)})`,
);
assert.ok(
  quietBare.bestWindowChange >= ARC_PRESENCE_STRIKING &&
    quietBare.bestWindowChange < quietBare.regionFloor,
  `presence-quiet: region read must land in the striking band [${ARC_PRESENCE_STRIKING}, ${quietBare.regionFloor}) (got ${quietBare.bestWindowChange.toFixed(3)})`,
);

assert.equal(
  quietBare.verdict,
  "dead",
  "presence-quiet: no gate flags → the pre-relief dead read holds",
);
assert.equal(quietBare.dead, true, "presence-quiet: bare call still hard-fails as dead");

const quietRelieved = scoreArc({
  beatPullPass: true,
  flashPass: true,
  fps: FPS,
  intent: null,
  rgb: arcQuietReveal,
});
assert.equal(
  quietRelieved.verdict,
  "inconclusive",
  "presence-quiet: both gates pass → inconclusive",
);
assert.equal(
  quietRelieved.inconclusive,
  "presenceQuiet",
  "presence-quiet: the reason is presenceQuiet",
);
assert.equal(quietRelieved.dead, false, "presence-quiet relief is an advisory PASS, never dead");

const quietOneGate = scoreArc({
  beatPullPass: true,
  flashPass: false,
  fps: FPS,
  intent: null,
  rgb: arcQuietReveal,
});
assert.equal(quietOneGate.verdict, "dead", "presence-quiet: one gate failing → no relief, dead");

const arcShort = wrapRgb(Array.from({ length: 4 }, () => grayFrame(120)));
const shortArc = scoreArc({ fps: FPS, intent: null, rgb: arcShort });
assert.equal(shortArc.verdict, "inconclusive", "too few frames → inconclusive");
assert.equal(shortArc.dead, false, "a too-short clip never hard-fails as dead");

const arcWithIntent = scoreArc({
  fps: FPS,
  intent: intentAt(Math.round(((ARC_FRAMES / 2 / FPS) * 1000) / 1) - 100),
  rgb: arcEvolving,
});
assert.ok(arcWithIntent.intentArc?.declared, "an intent with a drop declares an arc check");
assert.equal(arcWithIntent.intentArc?.meetsArc, true, "a uniform sweep meets its declared arc");

console.log(
  `arc: evolving=${evolvingArc.wholeClipChange.toFixed(3)}(${evolvingArc.verdict}) dead=${deadArc.wholeClipChange.toFixed(3)}/win${deadArc.bestWindowChange.toFixed(3)}(${deadArc.verdict}) reveal=${revealArc.wholeClipChange.toFixed(3)}/win${revealArc.bestWindowChange.toFixed(3)}(${revealArc.verdict}) short=${shortArc.verdict} intentArc.meets=${arcWithIntent.intentArc?.meetsArc}`,
);
console.log(
  "✓ arc/deadness: a sweeping structure reads evolving, frozen bars under grain read DEAD (laundering guard), a concentrated subject-reveal is rescued by the best-window read, short is inconclusive, intent arc folds",
);

const SEAM_FRAMES = 40;
const SEAM_ROW = 57;
const SEAM_COL = 22;

const seamRowFrame = (t: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      const base = 40 + (y / FH) * 40;
      const jump = y > SEAM_ROW ? 120 : 0;
      const v = clamp8(base + jump + speckle(y * FW + x, t, 8));
      const p = (y * FW + x) * 3;
      f[p] = v;
      f[p + 1] = v;
      f[p + 2] = v;
    }
  }
  return f;
};

const seamHalfRowFrame = (t: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      const base = 40 + (y / FH) * 40;
      const jump = y > SEAM_ROW && x < FW / 2 ? 120 : 0;
      const v = clamp8(base + jump + speckle(y * FW + x, t, 8));
      const p = (y * FW + x) * 3;
      f[p] = v;
      f[p + 1] = v;
      f[p + 2] = v;
    }
  }
  return f;
};

const seamColFrame = (t: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      const base = 40 + (x / FW) * 40;
      const jump = x > SEAM_COL ? 120 : 0;
      const v = clamp8(base + jump + speckle(y * FW + x, t, 8));
      const p = (y * FW + x) * 3;
      f[p] = v;
      f[p + 1] = v;
      f[p + 2] = v;
    }
  }
  return f;
};

const cleanFrame = (t: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      const v = clamp8(
        70 +
          40 * Math.sin((x / FW) * Math.PI) * Math.cos((y / FH) * Math.PI) +
          speckle(y * FW + x, t, 26),
      );
      const p = (y * FW + x) * 3;
      f[p] = v;
      f[p + 1] = v;
      f[p + 2] = v;
    }
  }
  return f;
};

const seamRow = scoreSeam(wrapRgb(Array.from({ length: SEAM_FRAMES }, (_, t) => seamRowFrame(t))));
assert.equal(seamRow.detected, true, "a hard horizontal discontinuity must be detected as a seam");
assert.equal(seamRow.seam?.axis, "row", "a horizontal seam is a ROW-axis discontinuity");
assert.ok(
  seamRow.seam !== null && Math.abs(seamRow.seam.positionPct - SEAM_ROW / FH) < 0.05,
  `the seam position must sit at the discontinuity (~${((SEAM_ROW / FH) * 100).toFixed(0)}%, got ${((seamRow.seam?.positionPct ?? 0) * 100).toFixed(0)}%)`,
);
assert.ok(
  (seamRow.seam?.frames ?? 0) >= SEAM_FRAMES / 4,
  "a baked-in seam persists across (nearly) every sampled frame",
);

const seamHalf = scoreSeam(
  wrapRgb(Array.from({ length: SEAM_FRAMES }, (_, t) => seamHalfRowFrame(t))),
);
assert.equal(
  seamHalf.detected,
  true,
  "a half-width negative-x-ray seam (left half only) must still be detected",
);
assert.equal(
  seamHalf.seam?.axis,
  "row",
  "the half-width negative-x-ray seam is a row discontinuity",
);

const seamCol = scoreSeam(wrapRgb(Array.from({ length: SEAM_FRAMES }, (_, t) => seamColFrame(t))));
assert.equal(seamCol.detected, true, "a hard vertical discontinuity must be detected as a seam");
assert.equal(seamCol.seam?.axis, "column", "a vertical seam is a COLUMN-axis discontinuity");
assert.ok(
  seamCol.seam !== null && Math.abs(seamCol.seam.positionPct - SEAM_COL / FW) < 0.06,
  `the column seam must sit at the discontinuity (~${((SEAM_COL / FW) * 100).toFixed(0)}%, got ${((seamCol.seam?.positionPct ?? 0) * 100).toFixed(0)}%)`,
);

const clean = scoreSeam(wrapRgb(Array.from({ length: SEAM_FRAMES }, (_, t) => cleanFrame(t))));
assert.equal(
  clean.detected,
  false,
  "a smooth field with no discontinuity must NOT warn (grain guard)",
);
assert.equal(clean.seam, null, "a clean field reports no seam");

const transient = scoreSeam(
  wrapRgb(Array.from({ length: SEAM_FRAMES }, (_, t) => (t < 2 ? seamRowFrame(t) : cleanFrame(t)))),
);
assert.equal(
  transient.detected,
  false,
  "a 2-frame transient must NOT trip the seam warn (persistence ≥3 sampled frames)",
);

console.log(
  `seam: full=${seamRow.detected}@${((seamRow.seam?.positionPct ?? 0) * 100).toFixed(0)}%(${seamRow.seam?.frames}/${seamRow.sampledFrames}) half=${seamHalf.detected} col=${seamCol.detected}@${((seamCol.seam?.positionPct ?? 0) * 100).toFixed(0)}% clean=${clean.detected} transient=${transient.detected}`,
);
console.log(
  "✓ spatial seam: a hard row/column discontinuity (incl. a half-width negative-x-ray cut) warns at the right position, a smooth grained field does NOT, and a 2-frame transient never trips the persistence guard",
);

const smallPatchFrame = (vHot: number, vRest: number): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      const inPatch = x >= 20 && x < 40 && y >= 40 && y < 56;
      const v = inPatch ? vHot : vRest;
      const idx = (y * FW + x) * 3;
      f[idx] = v;
      f[idx + 1] = v;
      f[idx + 2] = v;
    }
  }
  return f;
};
const localizedStrobe = wrapRgb(
  Array.from({ length: FRAMES }, (_, t) =>
    Math.floor(t / 3) % 2 === 0 ? smallPatchFrame(HOT, 25) : smallPatchFrame(COLD, 25),
  ),
);
const localizedR = scoreFlashSafety(localizedStrobe);
assert.equal(
  localizedR.unsafe,
  true,
  "a localized 10-degree patch strobe (~4.4% frame area) must be caught as UNSAFE",
);

const stepperCurve = makeCurve(clipMs, (ms) => 0.5 + 0.45 * Math.sin((2 * Math.PI * ms) / 345));
const stepperSamples = Array.from(
  { length: DELTA_LEN },
  (_, f) => 0.5 + 0.45 * Math.sin((2 * Math.PI * ((f / FPS) * 1000)) / 345),
);
const materialDelta = stepperSamples.map((v, i) =>
  i === 0 ? Math.abs(stepperSamples[1] - v) : Math.abs(v - stepperSamples[i - 1]),
);
const materialCoupling = scoreCoupling({
  audio: audioFrom(stepperCurve, { raw: { bass: 3, mid: 3, treble: 3 } }),
  delta: materialDelta,
  fps: FPS,
  intent: null,
});
assert.equal(
  materialCoupling.verdict,
  "alive",
  "Doctrine-7 periodic material pulse (delta=|da/dt|) must score ALIVE",
);

const breakdownCurve = makeCurve(clipMs, (ms) =>
  ms < clipMs / 2
    ? 0.1 + 0.03 * Math.sin(ms / 60)
    : 0.85 + 0.08 * Math.sin((2 * Math.PI * ms) / 345),
);
const linearRampDelta = Array.from({ length: DELTA_LEN }, (_, f) => 0.02 + 0.2 * (f / DELTA_LEN));
const rampCoupling = scoreCoupling({
  audio: audioFrom(breakdownCurve, { raw: { bass: 4, mid: 3, treble: 3 } }),
  delta: linearRampDelta,
  fps: FPS,
  intent: null,
});
assert.equal(
  rampCoupling.verdict,
  "dead",
  "audio-deaf linear ramp against breakdown->drop must read DEAD, not P100",
);

const intentWithLiveBinding = checkIntent({
  audio: audioFrom(pulsingCurve, { raw: { bass: 3, mid: 3, treble: 3 } }),
  delta: aliveDelta,
  fps: FPS,
  intent: intentAt(DROP_MS),
  meanL: meanLBurst,
});
assert.ok(
  intentWithLiveBinding.bindings[0].couplingPercentile >= 95,
  "checkIntent must populate real couplingPercentile for reactive bindings",
);

const slowCrescendo = wrapRgb(
  Array.from({ length: ARC_FRAMES }, (_, t) => grayFrame(25 + Math.round((t / ARC_FRAMES) * 145))),
);
const crescendoArc = scoreArc({ fps: FPS, intent: null, rgb: slowCrescendo });
assert.equal(
  crescendoArc.verdict,
  "evolving",
  "a slow atmospheric crescendo without hard edges must read EVOLVING via net span",
);

const deadWithCloseCard = wrapRgb(
  Array.from({ length: ARC_FRAMES }, (_, t) => {
    const prog = t / ARC_FRAMES;
    if (prog >= 0.88) {
      return arcBandFrame(Math.floor(ARC_FRAMES * 0.5));
    }
    return arcStaticBars(t);
  }),
);
const closeCardArc = scoreArc({ fps: FPS, intent: null, rgb: deadWithCloseCard });
assert.equal(closeCardArc.verdict, "dead", "CloseCard at 88..100% must never rescue a dead shader");

const deadWithDefaultCloseCard = wrapRgb(
  Array.from({ length: 600 }, (_, t) => {
    const prog = t / 599;
    if (prog >= 0.85) {
      return grayFrame(230);
    }
    return grayFrame(30);
  }),
);
const defaultCloseCardArc = scoreArc({ fps: FPS, intent: null, rgb: deadWithDefaultCloseCard });
assert.equal(
  defaultCloseCardArc.verdict,
  "dead",
  "default CloseCard starting at 85% must never rescue a dead shader",
);

const repeatingCycleFrames = wrapRgb(
  Array.from({ length: 600 }, (_, t) => {
    const phase = Math.sin((2 * Math.PI * (t / FPS)) / 2.0);
    return grayFrame(Math.round(125 + 100 * phase));
  }),
);
const repeatingCycleArc = scoreArc({ fps: FPS, intent: null, rgb: repeatingCycleFrames });
assert.equal(
  repeatingCycleArc.verdict,
  "dead",
  "a repeating 2-second brightness cycle must read DEAD, not evolving",
);
assert.equal(repeatingCycleArc.dead, true, "repeating 2-second loop hard-fails arc.dead");

const redPatchFrame = (
  patchW: number,
  patchH: number,
  r: number,
  g: number,
  b: number,
  bg = 25,
): Float32Array => {
  const f = new Float32Array(PIX * 3);
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      const inPatch = x >= 20 && x < 20 + patchW && y >= 40 && y < 40 + patchH;
      const idx = (y * FW + x) * 3;
      f[idx] = inPatch ? r : bg;
      f[idx + 1] = inPatch ? g : bg;
      f[idx + 2] = inPatch ? b : bg;
    }
  }
  return f;
};

const redPatchJustAbove = wrapRgb(
  Array.from({ length: FRAMES }, (_, t) =>
    Math.floor(t / 3) % 2 === 0 ? redPatchFrame(9, 9, 255, 0, 0) : redPatchFrame(9, 9, 25, 25, 25),
  ),
);
const redPatchJustAboveR = scoreFlashSafety(redPatchJustAbove);
assert.ok(
  redPatchJustAboveR.maxRedFlashesPerSec > 3,
  `saturated red patch just above 25% of one window (27%) must trigger red flashes (got ${redPatchJustAboveR.maxRedFlashesPerSec}/s)`,
);
assert.equal(
  redPatchJustAboveR.unsafe,
  true,
  "saturated red patch just above area threshold must be UNSAFE",
);

const redPatchLowChroma = wrapRgb(
  Array.from({ length: FRAMES }, (_, t) =>
    Math.floor(t / 3) % 2 === 0
      ? redPatchFrame(10, 9, 255, 0, 0)
      : redPatchFrame(10, 9, 255, 70, 0),
  ),
);
const redPatchLowChromaR = scoreFlashSafety(redPatchLowChroma);
assert.equal(
  redPatchLowChromaR.maxRedFlashesPerSec,
  0,
  "small chromaticity shift between red and orange must not count as red flash",
);

const localizedHz = (hz: number, totalFrames: number): RgbFrames => {
  const halfPeriod = FPS / (2 * hz);
  return wrapRgb(
    Array.from({ length: totalFrames }, (_, t) =>
      Math.floor(t / halfPeriod) % 2 === 0 ? smallPatchFrame(HOT, 25) : smallPatchFrame(COLD, 25),
    ),
  );
};

const localized2Hz = scoreFlashSafety(localizedHz(2, 180));
assert.equal(
  localized2Hz.maxGeneralFlashesPerSec,
  2,
  `localized 2 Hz pulse must report 2 flashes/sec, not 4 (got ${localized2Hz.maxGeneralFlashesPerSec})`,
);
assert.equal(localized2Hz.unsafe, false, "localized 2 Hz pulse must be SAFE");

const localized3Hz = scoreFlashSafety(localizedHz(3, 180));
assert.equal(
  localized3Hz.maxGeneralFlashesPerSec,
  3,
  `localized 3 Hz pulse sits at the 3/s limit (got ${localized3Hz.maxGeneralFlashesPerSec})`,
);
assert.equal(localized3Hz.unsafe, false, "localized 3 Hz pulse must be SAFE at the 3/s limit");

const localized4Hz = scoreFlashSafety(localizedHz(4, 180));
assert.ok(
  localized4Hz.maxGeneralFlashesPerSec >= 4,
  `localized 4 Hz pulse exceeds the 3/s limit (got ${localized4Hz.maxGeneralFlashesPerSec})`,
);
assert.equal(localized4Hz.unsafe, true, "localized 4 Hz pulse must be UNSAFE above the 3/s limit");

const axisDeltaConst = Array.from({ length: DELTA_LEN }, () => 0.04);
const axisLumaBass = Array.from({ length: DELTA_LEN + 1 }, (_, f) => {
  const ms = (f / FPS) * 1000;
  return 0.25 + 0.5 * (0.5 + 0.5 * Math.sin((2 * Math.PI * ms) / 1000));
});
const axisAudio = audioFrom(pulsingCurve, { raw: { bass: 3, mid: 3, treble: 3 } });
const axisIntent: RenderIntent = {
  ...intentAt(DROP_MS),
  bindings: [
    { axis: "width", band: "bass", element: "veins", intendedStrength: "strong" },
    { axis: "brightness", band: "bass", element: "glow", intendedStrength: "strong" },
  ],
};
const axisCheck = checkIntent({
  audio: axisAudio,
  delta: axisDeltaConst,
  fps: FPS,
  intent: axisIntent,
  meanL: axisLumaBass,
});
assert.equal(
  axisCheck.bindings[0].pass,
  false,
  "luminance following bass must NOT satisfy a structural width binding when delta is constant",
);
assert.ok(
  axisCheck.bindings[0].actualCoupling < 0.1,
  `structural width binding with constant delta must score near 0 (got ${axisCheck.bindings[0].actualCoupling})`,
);
assert.equal(
  axisCheck.bindings[1].pass,
  true,
  "luminance following bass must satisfy a light brightness binding",
);
assert.ok(
  axisCheck.bindings[1].couplingPercentile >= 95,
  `light brightness binding must clear P95 (got P${axisCheck.bindings[1].couplingPercentile})`,
);

const reverseAxisCheck = checkIntent({
  audio: axisAudio,
  delta: aliveDelta,
  fps: FPS,
  intent: axisIntent,
  meanL: flatMeanL,
});
assert.equal(
  reverseAxisCheck.bindings[0].pass,
  true,
  "structural delta following bass must satisfy width binding",
);
assert.equal(
  reverseAxisCheck.bindings[1].pass,
  false,
  "constant luminance must NOT satisfy brightness binding when only delta moves",
);

const hitBeatGrid: number[] = [];
for (let ms = 0; ms < clipMs; ms += 345) {
  hitBeatGrid.push(ms);
}
const hitOnsets = hitBeatGrid.filter((_, idx) => idx % 2 === 0).map((ms) => ms + 120);
const hitAudio: CosmosAudio = {
  bassCurve: flatCurve,
  beatGrid: hitBeatGrid,
  bpm: 174,
  durationMs: clipMs,
  energyCurve: flatCurve,
  file: "hit-test.wav",
  fluxCurve: makeCurve(clipMs, () => 0.01),
  kickCurve: makeCurve(clipMs, () => 0.01),
  midCurve: flatCurve,
  onsets: hitOnsets,
  snareCurve: makeCurve(clipMs, () => 0.01),
  startMs: 0,
  trebleCurve: flatCurve,
};
const hitFrameMs = 1000 / FPS;
const hitDrivenDelta = Array.from({ length: DELTA_LEN }, (_, f) => {
  const nowMs = f * hitFrameMs;
  const { pulse: beat } = computeBeatState(hitBeatGrid, nowMs, {
    bpm: hitAudio.bpm,
    decay: DEFAULT_BEAT_DECAY,
    frameMs: hitFrameMs,
  });
  const onset = computeOnsetPulse(hitOnsets, nowMs, DEFAULT_HIT_ONSET_WINDOW_MS, hitFrameMs);
  return 0.02 + 0.2 * computeHit(beat, onset);
});
const hitIntent: RenderIntent = {
  ...intentAt(DROP_MS),
  bindings: [{ axis: "width", band: "hit", element: "veins", intendedStrength: "strong" }],
};
const hitIntentCheck = checkIntent({
  audio: hitAudio,
  delta: hitDrivenDelta,
  fps: FPS,
  intent: hitIntent,
  meanL: flatMeanL,
});
assert.equal(
  hitIntentCheck.bindings[0].pass,
  true,
  "a fixture driven by computeHit with quiet transient curves must pass the declared hit binding",
);
assert.ok(
  hitIntentCheck.bindings[0].actualCoupling > 0.9,
  `hit binding coupling should closely match computeHit (got ${hitIntentCheck.bindings[0].actualCoupling.toFixed(3)})`,
);
assert.ok(
  hitIntentCheck.bindings[0].couplingPercentile >= 95,
  `hit binding must clear P95 (got P${hitIntentCheck.bindings[0].couplingPercentile})`,
);
const hitCoupling = scoreCoupling({
  audio: hitAudio,
  delta: hitDrivenDelta,
  fps: FPS,
  intent: hitIntent,
  meanL: flatMeanL,
});
assert.equal(hitCoupling.headlineBand, "hit", "scoreCoupling resolves headlineBand=hit");
assert.equal(hitCoupling.verdict, "alive", "scoreCoupling reads alive on computeHit signal");

const ffmpegBin = process.env.FLUNCLE_FFMPEG ?? "ffmpeg";
assert.equal(
  spawnSync(ffmpegBin, ["-version"], { stdio: "ignore" }).status,
  0,
  `the H.264 flash and arc gate fixtures need ffmpeg: install it or point FLUNCLE_FFMPEG at a working binary (${ffmpegBin} -version failed)`,
);

const tighteningFlareSynth = scoreFlashSafety({
  fps: FPS,
  frames: Array.from({ length: 150 }, (_, t) => {
    const f = new Float32Array(PIX * 3);
    const inBurst = t >= 30 && t < 54;
    const phase = inBurst ? (t - 30) % 6 : 0;
    for (let y = 0; y < FH; y++) {
      for (let x = 0; x < FW; x++) {
        let v = 0;
        if (phase === 1 || phase === 3) {
          if (x >= 24 && x < 36 && y >= 43 && y < 51) {
            v = 190;
          }
        } else if (phase === 2 && x >= 26 && x < 34 && y >= 43 && y < 51) {
          v = 248;
        }
        const p = (y * FW + x) * 3;
        f[p] = v;
        f[p + 1] = v;
        f[p + 2] = v;
      }
    }
    return f;
  }),
  height: FH,
  width: FW,
});
assert.equal(
  tighteningFlareSynth.maxGeneralFlashesPerSec,
  4,
  `tightening flare (32% -> 21.3% brighter core -> 32% -> dark) must count all 4 flashes/s (got ${tighteningFlareSynth.maxGeneralFlashesPerSec})`,
);
assert.equal(tighteningFlareSynth.unsafe, true, "tightening flare burst must be unsafe");
assert.ok(
  tighteningFlareSynth.worstWindowArea >= 0.3,
  `tightening flare worstWindowArea must reflect the 32% transition area (got ${tighteningFlareSynth.worstWindowArea.toFixed(3)})`,
);

const narrowOnlyCoreSynth = scoreFlashSafety({
  fps: FPS,
  frames: Array.from({ length: 150 }, (_, t) => {
    const f = new Float32Array(PIX * 3);
    const inBurst = t >= 30 && t < 54;
    const phase = inBurst ? (t - 30) % 6 : 0;
    for (let y = 0; y < FH; y++) {
      for (let x = 0; x < FW; x++) {
        const v = phase === 2 && x >= 26 && x < 34 && y >= 43 && y < 51 ? 248 : 0;
        const p = (y * FW + x) * 3;
        f[p] = v;
        f[p + 1] = v;
        f[p + 2] = v;
      }
    }
    return f;
  }),
  height: FH,
  width: FW,
});
assert.equal(
  narrowOnlyCoreSynth.maxGeneralFlashesPerSec,
  0,
  `pure 21.3% core pulse below 25% area must not count as unsafe flash (got ${narrowOnlyCoreSynth.maxGeneralFlashesPerSec})`,
);
assert.equal(narrowOnlyCoreSynth.unsafe, false, "pure 21.3% core pulse must stay safe");

const counterphaseGray = (x: number, y: number, t: number, regionAFlashes: boolean): number => {
  if (y < 40 || y >= 48) {
    return 0;
  }
  const regionBBright = Math.floor(t / 3) % 2 === 0;
  if (x % 10 < 6) {
    return regionAFlashes && !regionBBright ? 140 : 20;
  }
  return regionBBright ? 255 : 20;
};

const counterphaseFrames = (regionAFlashes: boolean): Float32Array[] =>
  Array.from({ length: 150 }, (_, t) => {
    const f = new Float32Array(PIX * 3);
    for (let y = 0; y < FH; y++) {
      for (let x = 0; x < FW; x++) {
        const v = counterphaseGray(x, y, t, regionAFlashes);
        const p = (y * FW + x) * 3;
        f[p] = v;
        f[p + 1] = v;
        f[p + 2] = v;
      }
    }
    return f;
  });

const counterphaseSynth = scoreFlashSafety(wrapRgb(counterphaseFrames(true)));
assert.ok(
  counterphaseSynth.maxGeneralFlashesPerSec >= 4,
  `a 32% region flashing in counterphase to a brighter 21% region must count its flashes even though the window average follows the brighter region (got ${counterphaseSynth.maxGeneralFlashesPerSec}/s)`,
);
assert.equal(
  counterphaseSynth.unsafe,
  true,
  "counterphase regions over 25% combined must be unsafe",
);
assert.ok(
  counterphaseSynth.worstWindowArea >= 0.5,
  `counterphase worstWindowArea must combine both regions (got ${counterphaseSynth.worstWindowArea.toFixed(3)})`,
);

const brighterRegionOnlySynth = scoreFlashSafety(wrapRgb(counterphaseFrames(false)));
assert.equal(
  brighterRegionOnlySynth.maxGeneralFlashesPerSec,
  0,
  `the 21% brighter region flashing alone stays under the area threshold (got ${brighterRegionOnlySynth.maxGeneralFlashesPerSec}/s)`,
);
assert.equal(brighterRegionOnlySynth.unsafe, false, "a 21% region flashing alone must stay safe");

const interleavedPulseGray = (x: number, t: number): number => {
  const phase = t % 7.5;
  const col = x % 10;
  if (col < 4) {
    return phase >= 3.5 && phase < 5.5 ? 240 : 20;
  }
  if (col < 6) {
    return phase < 2 ? 200 : 20;
  }
  return 20;
};

const interleavedPulseSynth = scoreFlashSafety(
  wrapRgb(
    Array.from({ length: 150 }, (_, t) => {
      const f = new Float32Array(PIX * 3);
      for (let y = 0; y < FH; y++) {
        for (let x = 0; x < FW; x++) {
          f.fill(interleavedPulseGray(x, t), (y * FW + x) * 3, (y * FW + x) * 3 + 3);
        }
      }
      return f;
    }),
  ),
);
assert.ok(
  interleavedPulseSynth.maxGeneralFlashesPerSec >= 4,
  `a 40% region flashing at 4 Hz between smaller pulses on other pixels must count its flashes; a rejected small-pulse pair must not consume the big flash (got ${interleavedPulseSynth.maxGeneralFlashesPerSec}/s)`,
);
assert.equal(interleavedPulseSynth.unsafe, true, "interleaved 4 Hz pulses over 40% must be unsafe");

const counterphaseRedSynth = scoreFlashSafety(
  wrapRgb(
    Array.from({ length: 150 }, (_, t) => {
      const f = new Float32Array(PIX * 3);
      const regionBRed = Math.floor(t / 3) % 2 === 0;
      for (let y = 0; y < FH; y++) {
        for (let x = 0; x < FW; x++) {
          const col = x % 20;
          const inBlock = y >= 40 && y < 46;
          const red = inBlock && (col < 12 ? regionBRed : col < 17 && !regionBRed);
          const p = (y * FW + x) * 3;
          f[p] = red ? 255 : 127;
          f[p + 1] = red ? 0 : 127;
          f[p + 2] = red ? 0 : 127;
        }
      }
      return f;
    }),
  ),
);
assert.ok(
  counterphaseRedSynth.maxRedFlashesPerSec >= 4,
  `a 10% red region flashing in counterphase to a larger 24% red region must count red flashes over their 34% combined area (got ${counterphaseRedSynth.maxRedFlashesPerSec}/s)`,
);
assert.equal(
  counterphaseRedSynth.unsafe,
  true,
  "counterphase red regions over 25% combined must be unsafe",
);

const encodeH264Fixture = (
  outPath: string,
  width: number,
  height: number,
  frameCount: number,
  drawFrame: (t: number, buf: Uint8Array) => void,
): void => {
  const frameBytes = width * height * 3;
  const raw = Buffer.alloc(frameBytes * frameCount);
  for (let t = 0; t < frameCount; t++) {
    drawFrame(t, raw.subarray(t * frameBytes, (t + 1) * frameBytes));
  }
  const proc = spawnSync(
    ffmpegBin,
    [
      "-y",
      "-v",
      "error",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-s",
      `${width}x${height}`,
      "-r",
      String(FPS),
      "-i",
      "pipe:0",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "12",
      "-pix_fmt",
      "yuv420p",
      outPath,
    ],
    { input: raw, maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(
    proc.status,
    0,
    `ffmpeg failed to encode ${outPath}: ${proc.stderr?.toString() ?? ""}`,
  );
};

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "fluncle-analyze-motion-"));
try {
  const redPatchMp4 = path.join(tmpDir, "red-patch-30pct.mp4");
  encodeH264Fixture(redPatchMp4, FW, FH, 150, (t, buf) => {
    const on = Math.floor(t / 3) % 2 === 0;
    const bg = Math.round(20 + (t / 150) * 90);
    for (let y = 0; y < FH; y++) {
      for (let x = 0; x < FW; x++) {
        const inPatch = x >= 20 && x < 30 && y >= 40 && y < 49;
        const idx = (y * FW + x) * 3;
        if (inPatch && on) {
          buf[idx] = 255;
          buf[idx + 1] = 0;
          buf[idx + 2] = 0;
        } else {
          buf[idx] = bg;
          buf[idx + 1] = bg;
          buf[idx + 2] = bg;
        }
      }
    }
  });
  const redPatchReport = analyzeMotion(redPatchMp4);
  assert.ok(
    redPatchReport.flashSafety.maxRedFlashesPerSec >= 4,
    `30 fps H.264 red patch over 30% of window at 5 Hz must detect red flashes (got ${redPatchReport.flashSafety.maxRedFlashesPerSec}/s)`,
  );
  assert.equal(redPatchReport.flashSafety.unsafe, true, "H.264 30% red patch must be unsafe");
  assert.equal(redPatchReport.gate.hardPass, false, "H.264 30% red patch must fail hardPass");
  assert.ok(
    redPatchReport.gate.blockingFailures.includes("flashSafety"),
    "H.264 30% red patch must fail on flashSafety",
  );

  const pulse2HzMp4 = path.join(tmpDir, "localized-2hz-20s.mp4");
  encodeH264Fixture(pulse2HzMp4, FW, FH, 600, (t, buf) => {
    const on = Math.floor(t / 7.5) % 2 === 0;
    const bg = Math.round(25 + (t / 600) * 130);
    for (let y = 0; y < FH; y++) {
      for (let x = 0; x < FW; x++) {
        const inPatch = x >= 20 && x < 40 && y >= 40 && y < 56;
        const v = inPatch ? (on ? HOT : COLD) : bg;
        const idx = (y * FW + x) * 3;
        buf[idx] = v;
        buf[idx + 1] = v;
        buf[idx + 2] = v;
      }
    }
  });
  const pulse2HzReport = analyzeMotion(pulse2HzMp4);
  assert.ok(
    pulse2HzReport.flashSafety.maxGeneralFlashesPerSec <= 2,
    `20s H.264 localized 2 Hz pulse must report <=2 flashes/s (got ${pulse2HzReport.flashSafety.maxGeneralFlashesPerSec})`,
  );
  assert.equal(pulse2HzReport.flashSafety.unsafe, false, "20s H.264 2 Hz pulse must be safe");
  assert.equal(pulse2HzReport.gate.hardPass, true, "20s H.264 2 Hz pulse must pass hardPass");

  const lateRevealMp4 = path.join(tmpDir, "late-reveal-20s.mp4");
  encodeH264Fixture(lateRevealMp4, FW, FH, 600, (t, buf) => {
    const prog = t / 600;
    let v = 30;
    if (prog >= 0.833 && prog < 0.847) {
      v = Math.round(30 + ((prog - 0.833) / (0.847 - 0.833)) * 180);
    } else if (prog >= 0.847) {
      v = 210;
    }
    buf.fill(v);
  });
  const lateRevealReport = analyzeMotion(lateRevealMp4);
  assert.equal(
    lateRevealReport.arc.verdict,
    "evolving",
    `20s H.264 fixture brightening 83.3..84.7% must clear arc (got ${lateRevealReport.arc.verdict}, change=${lateRevealReport.arc.wholeClipChange.toFixed(3)})`,
  );
  assert.equal(lateRevealReport.arc.dead, false, "late pre-card reveal must not fail arc.dead");
  assert.equal(lateRevealReport.gate.hardPass, true, "late pre-card reveal must pass hardPass");

  const cardOnlyMp4 = path.join(tmpDir, "card-only-20s.mp4");
  encodeH264Fixture(cardOnlyMp4, FW, FH, 600, (t, buf) => {
    const prog = t / 599;
    buf.fill(prog >= 0.85 ? 210 : 30);
  });
  const cardOnlyReport = analyzeMotion(cardOnlyMp4);
  assert.equal(cardOnlyReport.arc.verdict, "dead", "20s H.264 card-only at >=85% must read dead");
  assert.equal(cardOnlyReport.gate.hardPass, false, "card-only fixture must fail hardPass");
  assert.ok(
    cardOnlyReport.gate.blockingFailures.includes("arc.dead"),
    "card-only fixture must block on arc.dead",
  );

  const repeating2sMp4 = path.join(tmpDir, "repeating-2s-20s.mp4");
  encodeH264Fixture(repeating2sMp4, FW, FH, 600, (t, buf) => {
    const phase = Math.sin((2 * Math.PI * (t / FPS)) / 2.0);
    const v = Math.round(125 + 100 * phase);
    buf.fill(v);
  });
  const repeating2sReport = analyzeMotion(repeating2sMp4);
  assert.equal(
    repeating2sReport.arc.verdict,
    "dead",
    `20s H.264 repeating 2s cycle must fail arc (got ${repeating2sReport.arc.verdict}, win=${repeating2sReport.arc.bestWindowChange.toFixed(3)})`,
  );
  assert.equal(repeating2sReport.gate.hardPass, false, "repeating 2s cycle must fail hardPass");
  assert.ok(
    repeating2sReport.gate.blockingFailures.includes("arc.dead"),
    "repeating 2s cycle must block on arc.dead",
  );

  const fourPulseBurstMp4 = path.join(tmpDir, "four-pulse-burst-800ms.mp4");
  encodeH264Fixture(fourPulseBurstMp4, FW, FH, 150, (t, buf) => {
    const inBurst = t >= 30 && t < 54;
    const on = inBurst && (t - 30) % 6 < 3;
    buf.fill(on ? 240 : 20);
  });
  const fourPulseReport = analyzeMotion(fourPulseBurstMp4);
  assert.equal(
    fourPulseReport.flashSafety.maxGeneralFlashesPerSec,
    4,
    `four full-frame pulses within 800 ms must count 4 flashes/s (got ${fourPulseReport.flashSafety.maxGeneralFlashesPerSec})`,
  );
  assert.equal(fourPulseReport.flashSafety.unsafe, true, "four-pulse 800 ms burst must be unsafe");
  assert.equal(fourPulseReport.gate.hardPass, false, "four-pulse 800 ms burst must fail hardPass");
  assert.ok(
    fourPulseReport.gate.blockingFailures.includes("flashSafety"),
    "four-pulse 800 ms burst must block on flashSafety",
  );

  const threePulseBurstMp4 = path.join(tmpDir, "three-pulse-burst-800ms.mp4");
  encodeH264Fixture(threePulseBurstMp4, FW, FH, 150, (t, buf) => {
    const inBurst = t >= 30 && t < 48;
    const on = inBurst && (t - 30) % 6 < 3;
    const bg = Math.round(20 + (t / 150) * 110);
    buf.fill(on ? 245 : bg);
  });
  const threePulseReport = analyzeMotion(threePulseBurstMp4);
  assert.equal(
    threePulseReport.flashSafety.maxGeneralFlashesPerSec,
    3,
    `three full-frame pulses within 800 ms must count 3 flashes/s without double-counting (got ${threePulseReport.flashSafety.maxGeneralFlashesPerSec})`,
  );
  assert.equal(threePulseReport.flashSafety.unsafe, false, "three-pulse burst must remain safe");

  const revealWithRepriseMp4 = path.join(tmpDir, "reveal-with-reprise-20s.mp4");
  encodeH264Fixture(revealWithRepriseMp4, FW, FH, 600, (t, buf) => {
    const inPreview = t >= 45 && t < 63;
    const inReprise = t >= 435 && t < 453;
    const bright = (t >= 300 && !inReprise) || inPreview;
    buf.fill(bright ? 225 : 25);
  });
  const revealWithRepriseReport = analyzeMotion(revealWithRepriseMp4);
  assert.equal(
    revealWithRepriseReport.arc.verdict,
    "evolving",
    `20s H.264 reveal with brief preview and reprise must read evolving (got ${revealWithRepriseReport.arc.verdict}, change=${revealWithRepriseReport.arc.wholeClipChange.toFixed(3)}, win=${revealWithRepriseReport.arc.bestWindowChange.toFixed(3)})`,
  );
  assert.equal(
    revealWithRepriseReport.arc.dead,
    false,
    "reveal with brief reprise must not fail arc.dead",
  );
  assert.equal(
    revealWithRepriseReport.gate.hardPass,
    true,
    "reveal with brief reprise must pass hardPass",
  );

  const aliasedCycleMp4 = path.join(tmpDir, "repeating-aliased-2670ms-20s.mp4");
  encodeH264Fixture(aliasedCycleMp4, FW, FH, 600, (t, buf) => {
    const phase = Math.sin((2 * Math.PI * t) / 80);
    buf.fill(Math.round(125 + 100 * phase));
  });
  const aliasedCycleReport = analyzeMotion(aliasedCycleMp4);
  assert.equal(
    aliasedCycleReport.arc.verdict,
    "dead",
    `phase-aliased 2.67s repeating cycle must still fail arc (got ${aliasedCycleReport.arc.verdict}, change=${aliasedCycleReport.arc.wholeClipChange.toFixed(3)})`,
  );
  assert.equal(aliasedCycleReport.gate.hardPass, false, "aliased cycle must fail hardPass");
  assert.ok(
    aliasedCycleReport.gate.blockingFailures.includes("arc.dead"),
    "aliased cycle must block on arc.dead",
  );

  const binStepMp4 = path.join(tmpDir, "gray-step-126-129-20s.mp4");
  encodeH264Fixture(binStepMp4, FW, FH, 600, (t, buf) => {
    buf.fill(t < 300 ? 126 : 129);
  });
  const binStepReport = analyzeMotion(binStepMp4);
  assert.equal(
    binStepReport.arc.verdict,
    "dead",
    `20s H.264 uniform gray step 126 -> 129 must read dead, not presence-quiet (got ${binStepReport.arc.verdict}, win=${binStepReport.arc.bestWindowChange.toFixed(3)})`,
  );
  assert.equal(
    binStepReport.gate.hardPass,
    false,
    "a histogram-bin-only change must fail hardPass",
  );
  assert.ok(
    binStepReport.gate.blockingFailures.includes("arc.dead"),
    "a histogram-bin-only change must block on arc.dead",
  );

  const interleavedPulseMp4 = path.join(tmpDir, "interleaved-pulses-4hz.mp4");
  encodeH264Fixture(interleavedPulseMp4, FW, FH, 150, (t, buf) => {
    for (let y = 0; y < FH; y++) {
      for (let x = 0; x < FW; x++) {
        buf.fill(interleavedPulseGray(x, t), (y * FW + x) * 3, (y * FW + x) * 3 + 3);
      }
    }
  });
  const interleavedPulseReport = analyzeMotion(interleavedPulseMp4);
  assert.ok(
    interleavedPulseReport.flashSafety.maxGeneralFlashesPerSec >= 4,
    `30 fps H.264 40% region flashing at 4 Hz between smaller pulses must count its flashes (got ${interleavedPulseReport.flashSafety.maxGeneralFlashesPerSec}/s)`,
  );
  assert.ok(
    interleavedPulseReport.gate.blockingFailures.includes("flashSafety"),
    "H.264 interleaved pulses must block on flashSafety",
  );

  const resolveTool = (name: string, override: string | undefined): string =>
    override ??
    spawnSync("sh", ["-c", `command -v ${name}`])
      .stdout.toString()
      .trim();
  const overrideDecode = spawnSync(
    process.execPath,
    [
      "-e",
      `import { analyzeMotion } from ${JSON.stringify(path.join(import.meta.dir, "analyze-motion.ts"))}; console.log(analyzeMotion(${JSON.stringify(binStepMp4)}).arc.verdict);`,
    ],
    {
      env: {
        FLUNCLE_FFMPEG: resolveTool("ffmpeg", process.env.FLUNCLE_FFMPEG),
        FLUNCLE_FFPROBE: resolveTool("ffprobe", process.env.FLUNCLE_FFPROBE),
        PATH: "/nonexistent",
      },
    },
  );
  assert.equal(
    overrideDecode.status,
    0,
    `analyzeMotion must decode through FLUNCLE_FFMPEG/FLUNCLE_FFPROBE without ffmpeg on PATH: ${overrideDecode.stderr.toString()}`,
  );
  assert.equal(
    overrideDecode.stdout.toString().trim(),
    "dead",
    "override decode reads the same verdict",
  );

  const counterphaseMp4 = path.join(tmpDir, "counterphase-5hz.mp4");
  encodeH264Fixture(counterphaseMp4, FW, FH, 150, (t, buf) => {
    for (let y = 0; y < FH; y++) {
      for (let x = 0; x < FW; x++) {
        const idx = (y * FW + x) * 3;
        buf.fill(counterphaseGray(x, y, t, true), idx, idx + 3);
      }
    }
  });
  const counterphaseReport = analyzeMotion(counterphaseMp4);
  assert.ok(
    counterphaseReport.flashSafety.maxGeneralFlashesPerSec >= 4,
    `30 fps H.264 32% region flashing at 5 Hz in counterphase to a brighter 21% region must count its flashes (got ${counterphaseReport.flashSafety.maxGeneralFlashesPerSec}/s)`,
  );
  assert.equal(
    counterphaseReport.gate.hardPass,
    false,
    "H.264 counterphase flash must fail hardPass",
  );
  assert.ok(
    counterphaseReport.gate.blockingFailures.includes("flashSafety"),
    "H.264 counterphase flash must block on flashSafety",
  );

  const tighteningFlareMp4 = path.join(tmpDir, "tightening-flare-20s.mp4");
  encodeH264Fixture(tighteningFlareMp4, FW, FH, 600, (t, buf) => {
    const inBurst = t >= 30 && t < 54;
    const phase = inBurst ? (t - 30) % 6 : 0;
    const bg = t >= 120 ? Math.round(((t - 120) / 480) * 140) : 0;
    for (let y = 0; y < FH; y++) {
      for (let x = 0; x < FW; x++) {
        let v = bg;
        if (phase === 1 || phase === 3) {
          if (x >= 24 && x < 36 && y >= 43 && y < 51) {
            v = 190;
          }
        } else if (phase === 2 && x >= 26 && x < 34 && y >= 43 && y < 51) {
          v = 248;
        }
        const idx = (y * FW + x) * 3;
        buf[idx] = v;
        buf[idx + 1] = v;
        buf[idx + 2] = v;
      }
    }
  });
  const tighteningFlareReport = analyzeMotion(tighteningFlareMp4);
  assert.equal(
    tighteningFlareReport.flashSafety.maxGeneralFlashesPerSec,
    4,
    `20s H.264 tightening flare (32% -> 21.3% core -> 32% -> dark) must count 4 flashes/s (got ${tighteningFlareReport.flashSafety.maxGeneralFlashesPerSec})`,
  );
  assert.equal(
    tighteningFlareReport.flashSafety.unsafe,
    true,
    "20s H.264 tightening flare must be unsafe",
  );
  assert.equal(
    tighteningFlareReport.gate.hardPass,
    false,
    "20s H.264 tightening flare must fail hardPass",
  );
  assert.ok(
    tighteningFlareReport.gate.blockingFailures.includes("flashSafety"),
    "20s H.264 tightening flare must block on flashSafety",
  );
} finally {
  rmSync(tmpDir, { force: true, recursive: true });
}
