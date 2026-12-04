import path from "node:path";

import { extractGrayFrames, structuralDelta } from "./frames";

const SAMPLE_W = 48;
const SAMPLE_H = 86;
const DEFAULT_FPS = 30;
const MIN_FLOW_SPEED = 0.03;
const JUMP_MIN_PX = 3;
const JUMP_RESIDUAL_RATIO = 0.5;
const JUMP_MIN_RESIDUAL = 0.05;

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

type FlowRegion = {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  areaFrac: number;
};

function buildFlowRegions(width: number, height: number): FlowRegion[] {
  const cols = width >= 24 ? (height > 1 ? 4 : 2) : width >= 12 ? 2 : 1;
  const rows = height >= 24 ? 4 : height >= 12 ? 2 : 1;
  const totalArea = Math.max(1, width * height);
  const regions: FlowRegion[] = [];
  for (let r = 0; r < rows; r++) {
    const y0 = Math.floor((r * height) / rows);
    const y1 = Math.floor(((r + 1) * height) / rows);
    for (let c = 0; c < cols; c++) {
      const x0 = Math.floor((c * width) / cols);
      const x1 = Math.floor(((c + 1) * width) / cols);
      const area = (x1 - x0) * (y1 - y0);
      if (area > 0) {
        regions.push({ areaFrac: area / totalArea, x0, x1, y0, y1 });
      }
    }
  }
  return regions;
}

const MIN_REGION_STD = 0.15;
const MIN_FLOW_R2 = 0.25;
const MIN_OPPOSING_DILATION_FRAC = 0.15;

type RegionFlowStats = {
  sxx: number;
  syy: number;
  sxy: number;
  sxt: number;
  syt: number;
  stt: number;
  sg2: number;
  sgt: number;
  sgAbsT: number;
  sxg: number;
  syg: number;
  is1d: boolean;
  valid: boolean;
};

const EMPTY_FLOW_STATS: RegionFlowStats = {
  is1d: false,
  sg2: 0,
  sgAbsT: 0,
  sgt: 0,
  stt: 0,
  sxg: 0,
  sxt: 0,
  sxx: 0,
  sxy: 0,
  syg: 0,
  syt: 0,
  syy: 0,
  valid: false,
};

function computeRegionFlowStats(
  a: Float32Array,
  b: Float32Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): RegionFlowStats {
  const xs = Math.max(1, x0);
  const xe = Math.min(width - 1, x1);
  if (xs >= xe) {
    return EMPTY_FLOW_STATS;
  }
  const ys = height <= 1 ? 0 : Math.max(1, y0);
  const ye = height <= 1 ? 1 : Math.min(height - 1, y1);
  if (ys >= ye) {
    return EMPTY_FLOW_STATS;
  }

  let sumA = 0;
  let sumB = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      sumA += a[row + x];
      sumB += b[row + x];
      count += 1;
    }
  }
  if (count === 0) {
    return EMPTY_FLOW_STATS;
  }
  const meanA = sumA / count;
  const meanB = sumB / count;
  let varA = 0;
  let varB = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      const da = a[row + x] - meanA;
      const db = b[row + x] - meanB;
      varA += da * da;
      varB += db * db;
    }
  }
  const stdA = Math.sqrt(varA / count);
  const stdB = Math.sqrt(varB / count);
  if (stdA < MIN_REGION_STD || stdB < MIN_REGION_STD) {
    return EMPTY_FLOW_STATS;
  }
  const invA = 1 / stdA;
  const invB = 1 / stdB;

  if (height <= 1) {
    let sxx = 0;
    let sxt = 0;
    let stt = 0;
    let sg2 = 0;
    let sgt = 0;
    let sgAbsT = 0;
    let sxg = 0;
    for (let x = xs; x < xe; x++) {
      const aL = (a[x - 1] - meanA) * invA;
      const aC = (a[x] - meanA) * invA;
      const aR = (a[x + 1] - meanA) * invA;
      const bL = (b[x - 1] - meanB) * invB;
      const bC = (b[x] - meanB) * invB;
      const bR = (b[x + 1] - meanB) * invB;
      const ix = 0.25 * (aR - aL + (bR - bL));
      const it = bC - aC;
      const g = Math.abs(ix);
      sxx += ix * ix;
      sxt += ix * it;
      stt += it * it;
      sg2 += g * g;
      sgt += g * it;
      sgAbsT += g * Math.abs(it);
      sxg += ix * g;
    }
    return {
      is1d: true,
      sg2,
      sgAbsT,
      sgt,
      stt,
      sxg,
      sxt,
      sxx,
      sxy: 0,
      syg: 0,
      syt: 0,
      syy: 0,
      valid: stt > 1e-9,
    };
  }

  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  let sxt = 0;
  let syt = 0;
  let stt = 0;
  let sg2 = 0;
  let sgt = 0;
  let sgAbsT = 0;
  let sxg = 0;
  let syg = 0;
  for (let y = ys; y < ye; y++) {
    const row = y * width;
    for (let x = xs; x < xe; x++) {
      const idx = row + x;
      const ix = 0.25 * ((a[idx + 1] - a[idx - 1]) * invA + (b[idx + 1] - b[idx - 1]) * invB);
      const iy =
        0.25 *
        ((a[idx + width] - a[idx - width]) * invA + (b[idx + width] - b[idx - width]) * invB);
      const it = (b[idx] - meanB) * invB - (a[idx] - meanA) * invA;
      const g = Math.hypot(ix, iy);
      sxx += ix * ix;
      syy += iy * iy;
      sxy += ix * iy;
      sxt += ix * it;
      syt += iy * it;
      stt += it * it;
      sg2 += g * g;
      sgt += g * it;
      sgAbsT += g * Math.abs(it);
      sxg += ix * g;
      syg += iy * g;
    }
  }
  return {
    is1d: false,
    sg2,
    sgAbsT,
    sgt,
    stt,
    sxg,
    sxt,
    sxx,
    sxy,
    syg,
    syt,
    syy,
    valid: stt > 1e-9,
  };
}

function solveRegionFlow(stats: RegionFlowStats, dilation = 0): [number, number] {
  if (!stats.valid || stats.stt <= 1e-9) {
    return [0, 0];
  }
  let sxt = stats.sxt;
  let syt = stats.syt;
  let sttRes = stats.stt;
  if (dilation !== 0) {
    const candStt = Math.max(
      0,
      stats.stt - 2 * dilation * stats.sgt + dilation * dilation * stats.sg2,
    );
    if (candStt < stats.stt) {
      sxt = stats.sxt - dilation * stats.sxg;
      syt = stats.syt - dilation * stats.syg;
      sttRes = candStt;
    }
  }
  if (sttRes <= 1e-9) {
    return [0, 0];
  }
  if (stats.is1d) {
    const reg = 1e-3 * Math.max(stats.sxx, 1);
    const vx = -sxt / (stats.sxx + reg);
    if (!Number.isFinite(vx)) {
      return [0, 0];
    }
    const res = sttRes + 2 * vx * sxt + vx * vx * stats.sxx;
    const explained = (sttRes - res) / stats.stt;
    return explained >= MIN_FLOW_R2 ? [vx, 0] : [0, 0];
  }
  const trace = stats.sxx + stats.syy;
  const reg = 1e-3 * Math.max(trace, 1);
  const a00 = stats.sxx + reg;
  const a11 = stats.syy + reg;
  const det = a00 * a11 - stats.sxy * stats.sxy;
  if (Math.abs(det) <= 1e-12) {
    return [0, 0];
  }
  const vx = -(a11 * sxt - stats.sxy * syt) / det;
  const vy = -(a00 * syt - stats.sxy * sxt) / det;
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) {
    return [0, 0];
  }
  const res =
    sttRes +
    2 * (vx * sxt + vy * syt) +
    vx * vx * stats.sxx +
    2 * vx * vy * stats.sxy +
    vy * vy * stats.syy;
  const explained = (sttRes - res) / stats.stt;
  return explained >= MIN_FLOW_R2 ? [vx, vy] : [0, 0];
}

function estimateFrameDilation(
  regionStats: RegionFlowStats[],
  rawFlows: Array<[number, number]>,
): number {
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  let sxt = 0;
  let syt = 0;
  let sxg = 0;
  let syg = 0;
  let sg2 = 0;
  let sgt = 0;
  let is1d = false;

  for (let r = 0; r < regionStats.length; r++) {
    const [vx, vy] = rawFlows[r];
    if (vx === 0 && vy === 0) {
      continue;
    }
    const st = regionStats[r];
    if (!st.valid || st.sgAbsT <= 1e-9) {
      continue;
    }
    is1d = st.is1d;
    const bias = Math.abs(st.sgt) / st.sgAbsT;
    const w = bias * bias;
    sxx += w * st.sxx;
    syy += w * st.syy;
    sxy += w * st.sxy;
    sxt += w * st.sxt;
    syt += w * st.syt;
    sxg += w * st.sxg;
    syg += w * st.syg;
    sg2 += w * st.sg2;
    sgt += w * st.sgt;
  }

  if (sg2 <= 1e-9) {
    return 0;
  }

  let sg2Perp = 0;
  let sgtPerp = 0;
  if (is1d) {
    const px = sxx > 1e-12 ? sxg / sxx : 0;
    sg2Perp = sg2 - px * sxg;
    sgtPerp = sgt - px * sxt;
  } else {
    const trace = sxx + syy;
    const reg = 1e-6 * Math.max(trace, 1);
    const a00 = sxx + reg;
    const a11 = syy + reg;
    const det = a00 * a11 - sxy * sxy;
    if (Math.abs(det) <= 1e-12) {
      return 0;
    }
    const px = (a11 * sxg - sxy * syg) / det;
    const py = (a00 * syg - sxy * sxg) / det;
    sg2Perp = sg2 - px * sxg - py * syg;
    sgtPerp = sgt - px * sxt - py * syt;
  }

  if (sg2Perp < MIN_OPPOSING_DILATION_FRAC * sg2) {
    return 0;
  }
  const d = sgtPerp / sg2Perp;
  return Number.isFinite(d) ? d : 0;
}

function estimateRegionFlow(
  a: Float32Array,
  b: Float32Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): [number, number] {
  return solveRegionFlow(computeRegionFlowStats(a, b, width, height, x0, y0, x1, y1));
}

function axisProfile(
  frame: Float32Array,
  width: number,
  height: number,
  alongX: boolean,
): Float64Array {
  const len = alongX ? width : height;
  const profile = new Float64Array(len);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      profile[alongX ? x : y] += frame[y * width + x];
    }
  }
  const across = alongX ? height : width;
  for (let i = 0; i < len; i++) {
    profile[i] /= across;
  }
  return profile;
}

function profileResidual(a: Float64Array, b: Float64Array, shift: number): number {
  const last = a.length - 1;
  let sum = 0;
  for (let i = 0; i <= last; i++) {
    sum += Math.abs(a[i] - b[Math.min(last, Math.max(0, i + shift))]);
  }
  return a.length > 0 ? sum / a.length : 0;
}

function profileJump(a: Float64Array, b: Float64Array): number {
  const still = profileResidual(a, b, 0);
  if (still < JUMP_MIN_RESIDUAL) {
    return 0;
  }
  const reach = Math.floor(a.length / 2);
  let bestShift = 0;
  let best = still;
  for (let shift = -reach; shift <= reach; shift++) {
    const r = profileResidual(a, b, shift);
    if (r < best) {
      best = r;
      bestShift = shift;
    }
  }
  return Math.abs(bestShift) >= JUMP_MIN_PX && best <= JUMP_RESIDUAL_RATIO * still ? bestShift : 0;
}

function frameResidual(
  a: Float32Array,
  b: Float32Array,
  width: number,
  height: number,
  dx: number,
  dy: number,
): number {
  let sum = 0;
  for (let y = 0; y < height; y++) {
    const by = Math.min(height - 1, Math.max(0, y + dy));
    for (let x = 0; x < width; x++) {
      const bx = Math.min(width - 1, Math.max(0, x + dx));
      sum += Math.abs(a[y * width + x] - b[by * width + bx]);
    }
  }
  return sum / Math.max(1, width * height);
}

function estimateJump(
  a: Float32Array,
  b: Float32Array,
  width: number,
  height: number,
): [number, number] {
  const jx = profileJump(axisProfile(a, width, height, true), axisProfile(b, width, height, true));
  const jy = profileJump(
    axisProfile(a, width, height, false),
    axisProfile(b, width, height, false),
  );
  if (jx === 0 && jy === 0) {
    return [0, 0];
  }
  const still = frameResidual(a, b, width, height, 0, 0);
  return frameResidual(a, b, width, height, jx, jy) <= JUMP_RESIDUAL_RATIO * still
    ? [jx, jy]
    : [0, 0];
}

function globalFlowSeries(
  frames: Float32Array[],
  unsmoothed: Float32Array[],
  width: number,
  height: number,
): { globalVx: number[]; globalVy: number[]; globalSpeeds: number[] } {
  const globalVx: number[] = [];
  const globalVy: number[] = [];
  const globalSpeeds: number[] = [];
  for (let i = 0; i < frames.length - 1; i++) {
    const [dx, dy] = estimateRegionFlow(
      frames[i],
      frames[i + 1],
      width,
      height,
      0,
      0,
      width,
      height,
    );
    const [jx, jy] = estimateJump(unsmoothed[i], unsmoothed[i + 1], width, height);
    const jumped = Math.hypot(jx, jy) > Math.hypot(dx, dy) + JUMP_MIN_PX;
    const vx = jumped ? jx : dx;
    const vy = jumped ? jy : dy;
    globalVx.push(vx);
    globalVy.push(vy);
    globalSpeeds.push(Math.hypot(vx, vy));
  }
  return { globalSpeeds, globalVx, globalVy };
}

function reversalStatsAtLag(
  vx: number[],
  vy: number[],
  lag: number,
): { weightedSum: number; weightTotal: number } {
  const m = vx.length;
  if (m < lag * 2 + 1) {
    return { weightTotal: 0, weightedSum: 0 };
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
  return { weightTotal, weightedSum };
}

function reversalAtLag(vx: number[], vy: number[], lag: number): number {
  const { weightedSum, weightTotal } = reversalStatsAtLag(vx, vy, lag);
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
  const unsmoothed = smoothFrames > 0 ? normalizeContrastFrames(rawFrames, 0) : frames;
  const { globalVx, globalVy, globalSpeeds } = globalFlowSeries(frames, unsmoothed, width, height);
  const globalMeanSpeed = meanArray(globalSpeeds);

  const regions = buildFlowRegions(width, height);
  const regionSeries =
    regions.length > 1
      ? regions.map((reg) => ({
          areaFrac: reg.areaFrac,
          meanSpeed: 0,
          speeds: [] as number[],
          vx: [] as number[],
          vy: [] as number[],
        }))
      : [];

  if (regions.length > 1) {
    for (let i = 0; i < n - 1; i++) {
      const statsList = regions.map((reg) =>
        computeRegionFlowStats(
          frames[i],
          frames[i + 1],
          width,
          height,
          reg.x0,
          reg.y0,
          reg.x1,
          reg.y1,
        ),
      );
      const rawFlows = statsList.map((st) => solveRegionFlow(st));
      const dilation = estimateFrameDilation(statsList, rawFlows);
      for (let r = 0; r < regions.length; r++) {
        const [dx, dy] = dilation !== 0 ? solveRegionFlow(statsList[r], dilation) : rawFlows[r];
        regionSeries[r].vx.push(dx);
        regionSeries[r].vy.push(dy);
        regionSeries[r].speeds.push(Math.hypot(dx, dy));
      }
    }
    for (const reg of regionSeries) {
      reg.meanSpeed = meanArray(reg.speeds);
    }
  }

  let regionMeanSpeed = 0;
  for (const reg of regionSeries) {
    regionMeanSpeed += reg.meanSpeed * reg.areaFrac;
  }
  const meanFlowSpeed = Math.max(globalMeanSpeed, regionMeanSpeed);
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
    if (globalVx.length < candidate * 2 + 1) {
      continue;
    }
    const globalScore =
      globalMeanSpeed >= MIN_FLOW_SPEED ? reversalAtLag(globalVx, globalVy, candidate) : 0;
    let regionWeightedSum = 0;
    let regionWeightTotal = 0;
    for (const reg of regionSeries) {
      if (reg.meanSpeed < MIN_FLOW_SPEED) {
        continue;
      }
      const stats = reversalStatsAtLag(reg.vx, reg.vy, candidate);
      regionWeightedSum += stats.weightedSum * reg.areaFrac;
      regionWeightTotal += stats.weightTotal * reg.areaFrac;
    }
    const regionScore = regionWeightTotal > 1e-6 ? regionWeightedSum / regionWeightTotal : 0;
    const s = Math.max(globalScore, regionScore);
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
