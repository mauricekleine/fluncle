import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { analyzeMotion } from "./analyze-motion";
import { extractFrames, scoreBeatPull } from "./detect-beat-pull";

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

const mirroredBands174 = Array.from({ length: FRAMES }, (_, t) => {
  const f = new Float32Array(W2 * H2);
  const offset = 3.5 * Math.sin((2 * Math.PI * t) / 10.34);
  for (let y = 0; y < H2; y++) {
    const sign = y < H2 / 2 ? 1 : -1;
    const shift = sign * offset;
    for (let x = 0; x < W2; x++) {
      const wave = Math.sin((2 * Math.PI * (x - shift)) / 12);
      f[y * W2 + x] = 128 + 80 * wave;
    }
  }
  return f;
});
const mirrored174R = scoreBeatPull(mirroredBands174, { height: H2, width: W2 });
assert.equal(
  mirrored174R.beatLocked,
  true,
  `mirrored bands reversing at 174 BPM must fail beatPull (score=${mirrored174R.score.toFixed(3)})`,
);
assert.ok(mirrored174R.score > 0.3, "mirrored 174 BPM bands must show deep regional reversal");

const counterDriftSmooth = Array.from({ length: FRAMES }, (_, t) => {
  const f = new Float32Array(W2 * H2);
  const offset = t * 0.45;
  for (let y = 0; y < H2; y++) {
    const sign = y < H2 / 2 ? 1 : -1;
    const shift = sign * offset;
    for (let x = 0; x < W2; x++) {
      const wave = Math.sin((2 * Math.PI * (x - shift)) / 12);
      f[y * W2 + x] = 128 + 80 * wave;
    }
  }
  return f;
});
const counterDriftR = scoreBeatPull(counterDriftSmooth, { height: H2, width: W2 });
assert.equal(
  counterDriftR.beatLocked,
  false,
  `smoothly counter-drifting bands without reversal must pass (score=${counterDriftR.score.toFixed(3)})`,
);
assert.ok(counterDriftR.score < 0.05, "smooth counter-drift has near-zero regional reversal");

const localizedInPlacePulse = Array.from({ length: FRAMES }, (_, t) => {
  const f = new Float32Array(W2 * H2);
  const pulse = 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / 10.34);
  for (let y = 0; y < H2; y++) {
    for (let x = 0; x < W2; x++) {
      const a = x >= 10 && x < 22 && y >= 15 && y < 35 ? 40 + 180 * pulse : 0;
      const b = x >= 26 && x < 40 && y >= 50 && y < 75 ? 180 : 0;
      f[y * W2 + x] = 25 + a + b;
    }
  }
  return f;
});
const localizedPulseR = scoreBeatPull(localizedInPlacePulse, { height: H2, width: W2 });
assert.equal(
  localizedPulseR.beatLocked,
  false,
  `localized in-place brightness pulse next to a static shape must pass (score=${localizedPulseR.score.toFixed(3)})`,
);

const widthPulseFilament = Array.from({ length: FRAMES }, (_, t) => {
  const f = new Float32Array(W2 * H2);
  const halfW = 4.5 + 2.5 * Math.sin((2 * Math.PI * t) / 10.34);
  const cx = W2 / 2;
  for (let y = 0; y < H2; y++) {
    for (let x = 0; x < W2; x++) {
      const dist = Math.abs(x - cx);
      const edge = Math.max(0, Math.min(1, (halfW - dist + 1) / 2));
      f[y * W2 + x] = 20 + 200 * edge;
    }
  }
  return f;
});
const widthPulseFilamentR = scoreBeatPull(widthPulseFilament, { height: H2, width: W2 });
assert.equal(
  widthPulseFilamentR.beatLocked,
  false,
  `fixed-center filament pulsing width at 174 BPM must pass (score=${widthPulseFilamentR.score.toFixed(3)})`,
);

const widthPulseWithStatic = Array.from({ length: FRAMES }, (_, t) => {
  const f = new Float32Array(W2 * H2);
  const halfW = 4.5 + 2.5 * Math.sin((2 * Math.PI * t) / 10.34);
  const cx = W2 / 2;
  for (let y = 0; y < H2; y++) {
    for (let x = 0; x < W2; x++) {
      const dist = Math.abs(x - cx);
      const filament = Math.max(0, Math.min(1, (halfW - dist + 1) / 2)) * 190;
      const staticBlock = x >= 2 && x < 10 && y >= 50 && y < 78 ? 170 : 0;
      f[y * W2 + x] = 20 + Math.max(filament, staticBlock);
    }
  }
  return f;
});
const widthPulseWithStaticR = scoreBeatPull(widthPulseWithStatic, { height: H2, width: W2 });
assert.equal(
  widthPulseWithStaticR.beatLocked,
  false,
  `width-pulsing filament beside a static shape must pass (score=${widthPulseWithStaticR.score.toFixed(3)})`,
);

const radialPulseOrb = Array.from({ length: FRAMES }, (_, t) => {
  const f = new Float32Array(W2 * H2);
  const radius = 10 + 4 * Math.sin((2 * Math.PI * t) / 10.34);
  const cx = W2 / 2;
  const cy = H2 / 2;
  for (let y = 0; y < H2; y++) {
    for (let x = 0; x < W2; x++) {
      const dist = Math.hypot(x - cx, y - cy);
      const edge = Math.max(0, Math.min(1, (radius - dist + 1) / 2));
      f[y * W2 + x] = 20 + 200 * edge;
    }
  }
  return f;
});
const radialPulseOrbR = scoreBeatPull(radialPulseOrb, { height: H2, width: W2 });
assert.equal(
  radialPulseOrbR.beatLocked,
  false,
  `fixed-center radial orb pulsing radius at 174 BPM must pass (score=${radialPulseOrbR.score.toFixed(3)})`,
);

const counterTranslatingFilaments = Array.from({ length: FRAMES }, (_, t) => {
  const f = new Float32Array(W2 * H2);
  const offset = 3.0 * Math.sin((2 * Math.PI * t) / 10.34);
  const leftCx = 12 - offset;
  const rightCx = 36 + offset;
  for (let y = 0; y < H2; y++) {
    for (let x = 0; x < W2; x++) {
      const leftBar = Math.max(0, Math.min(1, (3 - Math.abs(x - leftCx) + 1) / 2));
      const rightBar = Math.max(0, Math.min(1, (3 - Math.abs(x - rightCx) + 1) / 2));
      f[y * W2 + x] = 20 + 200 * Math.max(leftBar, rightBar);
    }
  }
  return f;
});
const counterFilamentsR = scoreBeatPull(counterTranslatingFilaments, { height: H2, width: W2 });
assert.equal(
  counterFilamentsR.beatLocked,
  true,
  `two independently counter-translating filaments at 174 BPM must fail beatPull (score=${counterFilamentsR.score.toFixed(3)})`,
);

const ffmpegBin = process.env.FLUNCLE_FFMPEG ?? "ffmpeg";
assert.equal(
  spawnSync(ffmpegBin, ["-version"], { stdio: "ignore" }).status,
  0,
  `the H.264 beat-pull gate fixtures need ffmpeg: install it or point FLUNCLE_FFMPEG at a working binary (${ffmpegBin} -version failed)`,
);

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "fluncle-beat-pull-"));
try {
  const mp4Path = path.join(tmpDir, "mirrored-174bpm-lossless.mp4");
  const vidW = 96;
  const vidH = 172;
  const vidFrames = 300;
  const frameBytes = vidW * vidH * 3;
  const raw = Buffer.alloc(frameBytes * vidFrames);
  for (let t = 0; t < vidFrames; t++) {
    const offset = 5.0 * Math.sin((2 * Math.PI * t) / 10.34);
    const base = t * frameBytes;
    const bgLift = Math.round((t / vidFrames) * 80);
    for (let y = 0; y < vidH; y++) {
      const sign = y < vidH / 2 ? 1 : -1;
      const shift = sign * offset;
      for (let x = 0; x < vidW; x++) {
        const wave = Math.sin((2 * Math.PI * (x - shift)) / 24);
        const v = Math.max(0, Math.min(255, Math.round(90 + bgLift + 75 * wave)));
        const p = base + (y * vidW + x) * 3;
        raw[p] = v;
        raw[p + 1] = v;
        raw[p + 2] = v;
      }
    }
  }
  const enc = spawnSync(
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
      `${vidW}x${vidH}`,
      "-r",
      "30",
      "-i",
      "pipe:0",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "0",
      "-pix_fmt",
      "yuv444p",
      mp4Path,
    ],
    { input: raw, maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(enc.status, 0, `ffmpeg failed: ${enc.stderr?.toString() ?? ""}`);

  const extracted = extractFrames(mp4Path);
  const losslessR = scoreBeatPull(extracted.frames, {
    fps: extracted.fps,
    height: extracted.height,
    width: extracted.width,
  });
  assert.ok(
    losslessR.pictureActivity > 1.5,
    `lossless mirrored bands fixture must exceed 1.5 pictureActivity (got ${losslessR.pictureActivity.toFixed(2)})`,
  );
  assert.equal(
    losslessR.beatLocked,
    true,
    `lossless H.264 mirrored 174 BPM bands must trigger beatPull (score=${losslessR.score.toFixed(3)})`,
  );

  const motionReport = analyzeMotion(mp4Path);
  assert.equal(motionReport.beatPull.beatLocked, true, "analyzeMotion catches mirrored beatPull");
  assert.equal(motionReport.gate.hardPass, false, "analyzeMotion fails hardPass on mirrored bands");
  assert.ok(
    motionReport.gate.blockingFailures.includes("beatPull"),
    "blockingFailures includes beatPull",
  );

  const filamentMp4Path = path.join(tmpDir, "width-pulse-filament-174bpm-20s.mp4");
  const filFrames = 600;
  const filRaw = Buffer.alloc(frameBytes * filFrames);
  for (let t = 0; t < filFrames; t++) {
    const halfW = 9 + 5 * Math.sin((2 * Math.PI * t) / 10.34);
    const base = t * frameBytes;
    const bgLift = Math.round((t / filFrames) * 85);
    const cx = vidW / 2;
    for (let y = 0; y < vidH; y++) {
      for (let x = 0; x < vidW; x++) {
        const dist = Math.abs(x - cx);
        const edge = Math.max(0, Math.min(1, (halfW - dist + 1.5) / 3));
        const v = Math.max(0, Math.min(255, Math.round(25 + bgLift + (235 - bgLift) * edge)));
        const p = base + (y * vidW + x) * 3;
        filRaw[p] = v;
        filRaw[p + 1] = v;
        filRaw[p + 2] = v;
      }
    }
  }
  const filEnc = spawnSync(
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
      `${vidW}x${vidH}`,
      "-r",
      "30",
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
      filamentMp4Path,
    ],
    { input: filRaw, maxBuffer: 128 * 1024 * 1024 },
  );
  assert.equal(filEnc.status, 0, `ffmpeg failed: ${filEnc.stderr?.toString() ?? ""}`);

  const filExtracted = extractFrames(filamentMp4Path);
  const filBeatPullR = scoreBeatPull(filExtracted.frames, {
    fps: filExtracted.fps,
    height: filExtracted.height,
    width: filExtracted.width,
  });
  assert.equal(
    filBeatPullR.beatLocked,
    false,
    `20s H.264 fixed-center filament pulsing threshold width at 174 BPM must pass beatPull (score=${filBeatPullR.score.toFixed(3)})`,
  );

  const filMotionReport = analyzeMotion(filamentMp4Path);
  assert.equal(
    filMotionReport.beatPull.beatLocked,
    false,
    `analyzeMotion must not flag beatPull on fixed-center width pulse (score=${filMotionReport.beatPull.score.toFixed(3)})`,
  );
  assert.equal(
    filMotionReport.gate.hardPass,
    true,
    `analyzeMotion must pass hardPass on evolving fixed-center width pulse (failures=${filMotionReport.gate.blockingFailures.join(",")})`,
  );

  const jumpMp4Path = path.join(tmpDir, "jumping-filament-174bpm-20s.mp4");
  const jumpRaw = Buffer.alloc(frameBytes * filFrames);
  for (let t = 0; t < filFrames; t++) {
    const jumped = t % (30 * (60 / 174)) < 2;
    const cx = jumped ? (2 * vidW) / 3 : vidW / 3;
    const base = t * frameBytes;
    const bgLift = Math.round((t / filFrames) * 85);
    for (let y = 0; y < vidH; y++) {
      for (let x = 0; x < vidW; x++) {
        const edge = Math.max(0, Math.min(1, (6 - Math.abs(x - cx) + 1.5) / 3));
        const v = Math.max(0, Math.min(255, Math.round(25 + bgLift + (235 - bgLift) * edge)));
        jumpRaw.fill(v, base + (y * vidW + x) * 3, base + (y * vidW + x) * 3 + 3);
      }
    }
  }
  const jumpEnc = spawnSync(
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
      `${vidW}x${vidH}`,
      "-r",
      "30",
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
      jumpMp4Path,
    ],
    { input: jumpRaw, maxBuffer: 128 * 1024 * 1024 },
  );
  assert.equal(jumpEnc.status, 0, `ffmpeg failed: ${jumpEnc.stderr?.toString() ?? ""}`);
  const jumpReport = analyzeMotion(jumpMp4Path);
  assert.equal(
    jumpReport.beatPull.beatLocked,
    true,
    `a filament jumping a third of the frame on each 174 BPM beat and snapping back two frames later must fail beatPull (score=${jumpReport.beatPull.score.toFixed(3)}, flow=${jumpReport.beatPull.meanFlowSpeed?.toFixed(3)})`,
  );
  assert.ok(
    jumpReport.gate.blockingFailures.includes("beatPull"),
    "the jumping filament must block on beatPull",
  );
} finally {
  rmSync(tmpDir, { force: true, recursive: true });
}

console.log(
  "✓ beat-pull scorer: optical-flow reversal catches fast/174BPM/87BPM/mirrored snap-back while passing smooth drift, counter-drift, woven textures, and Doctrine-7 in-place pulses",
);
