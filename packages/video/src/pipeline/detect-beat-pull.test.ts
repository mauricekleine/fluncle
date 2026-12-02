import assert from "node:assert/strict";

import { scoreBeatPull } from "./detect-beat-pull";

const N = 64;
const FRAMES = 300;
const SIGMA = 6;

const bump = (pos: number, x: number): number =>
  200 * Math.exp(-((x - pos) ** 2) / (2 * SIGMA * SIGMA));

const speckle = (x: number, t: number, amp: number): number => {
  const h = ((x * 374761393) ^ (Math.floor(t / 1.25) * 668265263)) >>> 0;
  return ((h % 1000) / 1000 - 0.5) * amp;
};

const strip = (pos: number, t: number, grain: number): Float32Array => {
  const f = new Float32Array(N);
  for (let x = 0; x < N; x++) {
    f[x] = 30 + bump(pos, x) + (grain ? speckle(x, t, grain) : 0);
  }
  return f;
};

const drift = Array.from({ length: FRAMES }, (_, t) => strip(12 + (40 * t) / FRAMES, t, 0));

const jitter = Array.from({ length: FRAMES }, (_, t) =>
  strip(32 + 12 * Math.sin((2 * Math.PI * t) / 5), t, 0),
);

const beatPull174 = Array.from({ length: FRAMES }, (_, t) =>
  strip(32 + 8 * Math.sin((2 * Math.PI * t) / 10.34), t, 0),
);

const halfTimePull87 = Array.from({ length: FRAMES }, (_, t) =>
  strip(32 + 8 * Math.sin((2 * Math.PI * t) / 20.69), t, 0),
);

const materialPulse = Array.from({ length: FRAMES }, (_, t) => {
  const gain = 0.4 + 0.6 * (0.5 + 0.5 * Math.sin((2 * Math.PI * t) / 10.34));
  const f = new Float32Array(N);
  for (let x = 0; x < N; x++) {
    f[x] = 20 + gain * bump(32, x);
  }
  return f;
});

const W2 = 48;
const H2 = 86;
const wovenDrift2d = Array.from({ length: FRAMES }, (_, t) => {
  const f = new Float32Array(W2 * H2);
  const shiftX = t * 0.45;
  const shiftY = t * 0.25;
  for (let y = 0; y < H2; y++) {
    for (let x = 0; x < W2; x++) {
      const wave =
        Math.sin((2 * Math.PI * (x - shiftX)) / 6) * Math.cos((2 * Math.PI * (y - shiftY)) / 6);
      f[y * W2 + x] = 120 + 60 * wave;
    }
  }
  return f;
});

const nearStaticOsc = Array.from({ length: FRAMES }, (_, t) =>
  strip(32 + 0.8 * Math.sin((2 * Math.PI * t) / 5), t, 0),
);

const driftR = scoreBeatPull(drift);
const jitterR = scoreBeatPull(jitter);
const pull174R = scoreBeatPull(beatPull174);
const pull87R = scoreBeatPull(halfTimePull87);
const pulseR = scoreBeatPull(materialPulse);
const wovenR = scoreBeatPull(wovenDrift2d, { height: H2, width: W2 });

console.log("drift     :", JSON.stringify(driftR));
console.log("jitter    :", JSON.stringify(jitterR));
console.log("pull174   :", JSON.stringify(pull174R));
console.log("pull87    :", JSON.stringify(pull87R));
console.log("pulse     :", JSON.stringify(pulseR));
console.log("woven2d   :", JSON.stringify(wovenR));

assert.equal(driftR.beatLocked, false, "a smooth glide must pass");
assert.ok(driftR.score < 0.05, "a smooth glide has near-zero velocity reversal");

assert.equal(wovenR.beatLocked, false, "a smoothly drifting woven texture must pass");
assert.ok(wovenR.score < 0.05, "drifting periodic texture has near-zero velocity reversal");

assert.equal(pulseR.beatLocked, false, "in-place Doctrine-7 material pulse must pass");
assert.ok(pulseR.score < 0.05, "in-place brightness pulse has zero translation flow");

assert.equal(jitterR.beatLocked, true, "fast oscillating motion must fail");
assert.ok(jitterR.score > 0.3, "oscillating motion has deep velocity reversal");

assert.equal(pull174R.beatLocked, true, "174 BPM beat-pull oscillation must fail");
assert.ok(pull174R.score > 0.3, "174 BPM beat-pull has deep velocity reversal");

assert.equal(pull87R.beatLocked, true, "87 BPM half-time beat-pull oscillation must fail");
assert.ok(pull87R.score > 0.3, "87 BPM half-time pull has deep velocity reversal");

const sparse = scoreBeatPull(jitter.slice(0, 6));
assert.ok(sparse.inconclusive, "a handful of frames is inconclusive");
assert.equal(sparse.beatLocked, false, "inconclusive never fails the gate");

const nearStaticOff = scoreBeatPull(nearStaticOsc, { lowMotionFloor: 0 });
const nearStaticOn = scoreBeatPull(nearStaticOsc, {
  lowMotionFloor: nearStaticOff.pictureActivity + 1,
});
assert.equal(nearStaticOff.beatLocked, true, "with lowMotionFloor=0 subtle oscillation fails");
assert.equal(nearStaticOn.inconclusive, "lowMotion", "below the floor a FAIL becomes lowMotion");
assert.equal(nearStaticOn.beatLocked, false, "the carve-out never fails the gate");
assert.equal(nearStaticOn.score, nearStaticOff.score, "the carve-out reports the same raw score");

const driftFloored = scoreBeatPull(drift, { lowMotionFloor: 1e6 });
assert.equal(driftFloored.beatLocked, false, "a clean glide stays a pass under any floor");
assert.equal(
  driftFloored.inconclusive,
  undefined,
  "the carve-out only ever softens a would-be FAIL",
);

console.log(
  "✓ beat-pull scorer: optical-flow reversal catches fast/174BPM/87BPM snap-back while passing smooth drift, woven textures, and Doctrine-7 in-place pulses",
);
