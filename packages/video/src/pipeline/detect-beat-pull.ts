import path from "node:path";

import { extractGrayFrames, structuralDelta } from "./frames";

const SAMPLE_W = 48;
const SAMPLE_H = 86;
const DEFAULT_FPS = 30;
const MIN_FLOW_SPEED = 0.03;

export type BeatPullOptions = {
  fps?: number;

  lagMs?: number;

  threshold?: number;

  minFrames?: number;

  smoothFrames?: number;

  lowMotionFloor?: number;

  width?: number;

  height?: number;
};

export type BeatPullResult = {
  score: number;

  beatLocked: boolean;

  samples: number;

  lagFrames: number;

  pictureActivity: number;

  meanFlowSpeed?: number;

  inconclusive?: string;
};

const DEFAULTS = {
  fps: DEFAULT_FPS,
  lagMs: 67,
  lowMotionFloor: 1.5,
  minFrames: 30,
  smoothFrames: 1,
  threshold: 0.16,
};

const meanArray = (xs: number[]): number => {
  if (xs.length === 0) {
    return 0;
  }
  let s = 0;
  for (const x of xs) {
    s += x;
  }
  return s / xs.length;
};

function inferDimensions(
  length: number,
  widthOpt?: number,
  heightOpt?: number,
): { width: number; height: number } {
  if (widthOpt && heightOpt && widthOpt * heightOpt === length) {
    return { height: heightOpt, width: widthOpt };
  }
  if (length === SAMPLE_W * SAMPLE_H) {
    return { height: SAMPLE_H, width: SAMPLE_W };
  }
  return { height: 1, width: length };
}

function normalizeContrastFrames(rawFrames: Float32Array[], smoothFrames: number): Float32Array[] {
  const n = rawFrames.length;
  if (n === 0) {
    return [];
  }
  const normalized = rawFrames.map((f) => {
    let sum = 0;
    for (let p = 0; p < f.length; p++) {
      sum += f[p];
    }
    const mean = sum / f.length;
    let varSum = 0;
    for (let p = 0; p < f.length; p++) {
      const d = f[p] - mean;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / f.length);
    const out = new Float32Array(f.length);
    if (std <= 1e-6) {
      return out;
    }
    const inv = 1 / std;
    for (let p = 0; p < f.length; p++) {
      out[p] = (f[p] - mean) * inv;
    }
    return out;
  });

  if (smoothFrames <= 0) {
    return normalized;
  }

  return normalized.map((_, i) => {
    const out = new Float32Array(normalized[0].length);
    const lo = Math.max(0, i - smoothFrames);
    const hi = Math.min(n - 1, i + smoothFrames);
    for (let j = lo; j <= hi; j++) {
      for (let p = 0; p < out.length; p++) {
        out[p] += normalized[j][p];
      }
    }
    const invW = 1 / (hi - lo + 1);
    for (let p = 0; p < out.length; p++) {
      out[p] *= invW;
    }
    return out;
  });
}

function estimateGlobalFlow(
  a: Float32Array,
  b: Float32Array,
  width: number,
  height: number,
): [number, number] {
  if (height <= 1) {
    let sxx = 0;
    let sxt = 0;
    for (let x = 1; x < width - 1; x++) {
      const ix = 0.25 * (a[x + 1] - a[x - 1] + (b[x + 1] - b[x - 1]));
      const it = b[x] - a[x];
      sxx += ix * ix;
      sxt += ix * it;
    }
    const reg = 1e-3 * Math.max(sxx, 1);
    const vx = -sxt / (sxx + reg);
    return [Number.isFinite(vx) ? vx : 0, 0];
  }

  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  let sxt = 0;
  let syt = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      const ix = 0.25 * (a[idx + 1] - a[idx - 1] + (b[idx + 1] - b[idx - 1]));
      const iy = 0.25 * (a[idx + width] - a[idx - width] + (b[idx + width] - b[idx - width]));
      const it = b[idx] - a[idx];
      sxx += ix * ix;
      syy += iy * iy;
      sxy += ix * iy;
      sxt += ix * it;
      syt += iy * it;
    }
  }
  const trace = sxx + syy;
  const reg = 1e-3 * Math.max(trace, 1);
  const a00 = sxx + reg;
  const a11 = syy + reg;
  const det = a00 * a11 - sxy * sxy;
  if (Math.abs(det) <= 1e-12) {
    return [0, 0];
  }
  const vx = -(a11 * sxt - sxy * syt) / det;
  const vy = -(a00 * syt - sxy * sxt) / det;
  return [Number.isFinite(vx) ? vx : 0, Number.isFinite(vy) ? vy : 0];
}

function reversalAtLag(vx: number[], vy: number[], lag: number): number {
  const m = vx.length;
  if (m < lag * 2 + 1) {
    return 0;
  }
  let weightedSum = 0;
  let weightTotal = 0;
  for (let i = lag; i < m - lag; i++) {
    let sumX = 0;
    let sumY = 0;
    let pathLen = 0;
    for (let k = i - lag; k < i + lag; k++) {
      sumX += vx[k];
      sumY += vy[k];
      pathLen += Math.hypot(vx[k], vy[k]);
    }
    if (pathLen <= 1e-6) {
      continue;
    }
    const net = Math.hypot(sumX, sumY);
    const rev = Math.max(0, 1 - net / pathLen);
    weightedSum += rev * pathLen;
    weightTotal += pathLen;
  }
  return weightTotal > 1e-6 ? weightedSum / weightTotal : 0;
}

export function extractFrames(videoPath: string): {
  fps: number;
  width: number;
  height: number;
  frames: Float32Array[];
} {
  return extractGrayFrames(videoPath, {
    height: SAMPLE_H,
    probeFps: true,
    width: SAMPLE_W,
  });
}

export function scoreBeatPull(
  rawFrames: Float32Array[],
  options: BeatPullOptions = {},
): BeatPullResult {
  const fps = options.fps ?? DEFAULTS.fps;
  const lagMs = options.lagMs ?? DEFAULTS.lagMs;
  const threshold = options.threshold ?? DEFAULTS.threshold;
  const minFrames = options.minFrames ?? DEFAULTS.minFrames;
  const smoothFrames = options.smoothFrames ?? DEFAULTS.smoothFrames;
  const lowMotionFloor = options.lowMotionFloor ?? DEFAULTS.lowMotionFloor;

  const lag = Math.max(1, Math.round((lagMs / 1000) * fps));
  const n = rawFrames.length;

  const base: Omit<BeatPullResult, "inconclusive"> = {
    beatLocked: false,
    lagFrames: lag,
    pictureActivity: 0,
    samples: n,
    score: 0,
  };

  if (n < Math.max(minFrames, lag * 4)) {
    return { ...base, inconclusive: "too few frames to judge" };
  }

  const step = structuralDelta(rawFrames, { smoothFrames });
  const pictureActivity = meanArray(step);
  if (step.every((s) => s === step[0])) {
    return { ...base, inconclusive: "no motion variation", pictureActivity };
  }

  const { width, height } = inferDimensions(rawFrames[0].length, options.width, options.height);
  const frames = normalizeContrastFrames(rawFrames, smoothFrames);

  const vx: number[] = [];
  const vy: number[] = [];
  const speeds: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const [dx, dy] = estimateGlobalFlow(frames[i], frames[i + 1], width, height);
    vx.push(dx);
    vy.push(dy);
    speeds.push(Math.hypot(dx, dy));
  }

  const meanFlowSpeed = meanArray(speeds);
  if (meanFlowSpeed < MIN_FLOW_SPEED) {
    return {
      ...base,
      beatLocked: false,
      meanFlowSpeed,
      pictureActivity,
      score: 0,
    };
  }

  const candidateLags = new Set<number>([lag]);
  if (options.lagMs === undefined) {
    candidateLags.add(Math.max(1, Math.round(0.17 * fps)));
    candidateLags.add(Math.max(1, Math.round(0.345 * fps)));
  }

  let bestScore = 0;
  let bestLag = lag;
  for (const candidate of candidateLags) {
    if (vx.length < candidate * 2 + 1) {
      continue;
    }
    const s = reversalAtLag(vx, vy, candidate);
    if (s > bestScore) {
      bestScore = s;
      bestLag = candidate;
    }
  }

  if (bestScore >= threshold && lowMotionFloor > 0 && pictureActivity < lowMotionFloor) {
    return {
      ...base,
      inconclusive: "lowMotion",
      lagFrames: bestLag,
      meanFlowSpeed,
      pictureActivity,
      score: bestScore,
    };
  }

  return {
    ...base,
    beatLocked: bestScore >= threshold,
    lagFrames: bestLag,
    meanFlowSpeed,
    pictureActivity,
    score: bestScore,
  };
}

function resolveVideo(target: string): string {
  if (target.endsWith(".mp4")) {
    return target;
  }
  const outDir = path.resolve(import.meta.dirname, "..", "..", "out");
  return path.join(outDir, `${target}.mp4`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const target = args.find((a) => !a.startsWith("--"));
  const asJson = args.includes("--json");

  if (!target) {
    console.error("usage: detect-beat-pull <trackId|video.mp4> [--json]");
    process.exit(2);
  }

  const extracted = extractFrames(resolveVideo(target));
  const result = scoreBeatPull(extracted.frames, {
    fps: extracted.fps,
    height: extracted.height,
    width: extracted.width,
  });

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.inconclusive) {
    console.log(`~ beat-pull: inconclusive (${result.inconclusive})`);
  } else if (result.beatLocked) {
    console.error(
      `✗ BEAT-PULL DETECTED — the picture snaps back on the beat (reversal ${result.score.toFixed(2)}, threshold ${DEFAULTS.threshold}).\n` +
        `  Motion is being yanked by the kick and jittering back and forth. Move that reactivity off position/travel into material (brightness/width/scale) — Motion law, doctrine 7 — and re-render.`,
    );
  } else {
    console.log(`✓ motion flows — no snap-back (reversal ${result.score.toFixed(2)}).`);
  }

  process.exit(result.beatLocked ? 1 : 0);
}
