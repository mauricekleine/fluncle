import { readFile } from "node:fs/promises";

import { type CosmosAudio, type EnergySample } from "../remotion/types";
import {
  type DecodedWav,
  HOP_MS,
  computeBands,
  emphasizeTransients,
  meanRange,
  normalizeBandsShared,
  normalizeInPlace,
  normalizePercentileSoft,
  onsetEnvelope,
  percentile,
} from "./audio-curves";

export {
  type Bands,
  type DecodedWav,
  computeBands,
  normalizeBandsShared,
  normalizePercentileSoft,
  onsetEnvelope,
  percentile,
} from "./audio-curves";

const TARGET_WINDOW_MS = 20000;

const BPM_SEARCH_MIN = 60;
const BPM_SEARCH_MAX = 200;

const HALF_TIME_MIN = 70;
const HALF_TIME_MAX = 100;

export function decodeWav(buf: Buffer): DecodedWav {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("analyzeAudio: not a RIFF/WAVE file");
  }

  let offset = 12;
  let sampleRate = 22050;
  let bitsPerSample = 16;
  let numChannels = 1;
  let audioFormat = 1;
  let dataOffset = -1;
  let dataLength = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (chunkId === "fmt ") {
      audioFormat = buf.readUInt16LE(body);
      numChannels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bitsPerSample = buf.readUInt16LE(body + 14);
    } else if (chunkId === "data") {
      dataOffset = body;
      dataLength = chunkSize;
    }
    offset = body + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0) {
    throw new Error("analyzeAudio: no data chunk in wav");
  }

  const availableBytes = Math.max(0, buf.length - dataOffset);
  if (dataLength > availableBytes) {
    throw new Error(
      `analyzeAudio: truncated wav — the data chunk header declares ${dataLength} bytes but only ${availableBytes} follow the data offset`,
    );
  }

  const frameCount = Math.floor(dataLength / ((bitsPerSample / 8) * numChannels));
  const samples = new Float32Array(frameCount);

  for (let i = 0; i < frameCount; i++) {
    let acc = 0;
    for (let c = 0; c < numChannels; c++) {
      const bytePos = dataOffset + (i * numChannels + c) * (bitsPerSample / 8);
      if (audioFormat === 3 && bitsPerSample === 32) {
        acc += buf.readFloatLE(bytePos);
      } else if (bitsPerSample === 16) {
        acc += buf.readInt16LE(bytePos) / 32768;
      } else if (bitsPerSample === 8) {
        acc += (buf.readUInt8(bytePos) - 128) / 128;
      } else if (bitsPerSample === 24) {
        const b0 = buf.readUInt8(bytePos);
        const b1 = buf.readUInt8(bytePos + 1);
        const b2 = buf.readUInt8(bytePos + 2);
        let v = b0 | (b1 << 8) | (b2 << 16);
        if (v & 0x800000) {
          v -= 0x1000000;
        }
        acc += v / 8388608;
      }
    }
    samples[i] = acc / numChannels;
  }

  return { sampleRate, samples };
}

function crestFactor(band: Float32Array): number {
  if (band.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < band.length; i++) {
    sum += band[i];
  }
  const mean = sum / band.length;
  return percentile(band, 0.98) / Math.max(mean, 1e-9);
}

export type BpmEstimate = {
  bpm: number;

  confidence: number;
};

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

function smoothOnset3(env: Float32Array): Float32Array {
  const n = env.length;
  if (n < 3) {
    return env;
  }
  const out = new Float32Array(n);
  out[0] = 0.75 * env[0] + 0.25 * env[1];
  for (let i = 1; i < n - 1; i++) {
    out[i] = 0.25 * env[i - 1] + 0.5 * env[i] + 0.25 * env[i + 1];
  }
  out[n - 1] = 0.25 * env[n - 2] + 0.75 * env[n - 1];
  return out;
}

export function estimateBpmDetailed(env: Float32Array, hopMs: number = HOP_MS): BpmEstimate {
  const smoothed = smoothOnset3(env);
  let mean = 0;
  for (let i = 0; i < smoothed.length; i++) {
    mean += smoothed[i];
  }
  mean /= Math.max(1, smoothed.length);
  const centered = new Float32Array(smoothed.length);
  for (let i = 0; i < smoothed.length; i++) {
    centered[i] = smoothed[i] - mean;
  }

  const bpmToLag = (bpm: number): number => (60 / bpm) * (1000 / hopMs);
  const lagToBpm = (lag: number): number => (60 * (1000 / hopMs)) / lag;

  const lagMin = Math.max(1, Math.floor(bpmToLag(BPM_SEARCH_MAX)));
  const lagMax = Math.ceil(bpmToLag(BPM_SEARCH_MIN));

  const corr = new Map<number, number>();
  const autocorr = (lag: number): number => {
    const cached = corr.get(lag);
    if (cached !== undefined) {
      return cached;
    }
    let acc = 0;
    for (let i = lag; i < centered.length; i++) {
      acc += centered[i] * centered[i - lag];
    }
    corr.set(lag, acc);
    return acc;
  };
  const r0 = autocorr(0);
  if (r0 <= 1e-12 || smoothed.length <= lagMin + 1) {
    return { bpm: lagToBpm(Math.max(1, lagMin)), confidence: 0 };
  }

  const nr = (lag: number): number =>
    lag >= centered.length || lag < 0 ? 0 : Math.max(0, autocorr(lag) / r0);

  const nrAt = (lag: number): number => Math.max(nr(Math.floor(lag)), nr(Math.ceil(lag)));
  const comb = (lag: number): number => nrAt(lag) + 0.5 * nrAt(2 * lag) + (1 / 3) * nrAt(3 * lag);

  let bestLag = lagMin;
  let bestScore = -Infinity;
  for (let lag = lagMin; lag <= lagMax && lag < centered.length; lag++) {
    const score = comb(lag) / lag ** 0.15;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  let bestDiv = 1;
  let bestDivScore = -Infinity;
  for (const d of [1.5, 2, 2.5, 3, 4]) {
    const subLag = bestLag / d;
    if (subLag < 2 || lagToBpm(subLag) > BPM_SEARCH_MAX) {
      continue;
    }
    const subStrength = nrAt(subLag);
    if (subStrength >= 0.38 * nr(bestLag) && subStrength > 0.05) {
      const subScore = comb(subLag);
      if (subScore > bestDivScore) {
        bestDivScore = subScore;
        bestDiv = d;
      }
    }
  }
  const resolvedLag = bestLag / bestDiv;

  const lo = Math.max(1, Math.floor(resolvedLag));
  const hi = Math.ceil(resolvedLag);
  const intLag = nr(hi) > nr(lo) ? hi : lo;

  const parabolic = (k: number): number => {
    if (k - 1 < 1 || k + 1 >= centered.length) {
      return k;
    }
    const rPrev = autocorr(k - 1);
    const rPeak = autocorr(k);
    const rNext = autocorr(k + 1);
    const denom = rPrev - 2 * rPeak + rNext;
    if (Math.abs(denom) <= 1e-9) {
      return k;
    }
    const offset = Math.max(-0.5, Math.min(0.5, (0.5 * (rPrev - rNext)) / denom));
    return k + offset;
  };
  let refinedLag = parabolic(intLag);

  for (const m of [2, 4, 8]) {
    const target = refinedLag * m;
    const centre = Math.round(target);
    if (centre + 3 >= centered.length) {
      break;
    }
    let anchorInt = centre;
    let anchorVal = -Infinity;
    for (let l = centre - 2; l <= centre + 2; l++) {
      if (l >= 2 && autocorr(l) > anchorVal) {
        anchorVal = autocorr(l);
        anchorInt = l;
      }
    }
    if (nr(anchorInt) < 0.2 * nr(intLag)) {
      continue;
    }
    refinedLag = parabolic(anchorInt) / m;
  }

  let bpm = lagToBpm(refinedLag);
  let folded = false;
  if (bpm >= HALF_TIME_MIN && bpm <= HALF_TIME_MAX) {
    const halfLag = refinedLag / 2;
    if (halfLag >= 1 && nrAt(halfLag) >= 0.28 * nr(intLag) && nrAt(halfLag) > 0.05) {
      bpm *= 2;
      folded = true;
    }
  }

  const peak = clamp01(nr(intLag));
  const harmonics = folded
    ? (clamp01(nrAt(refinedLag / 2)) + clamp01(nrAt(2 * refinedLag))) / 2
    : (clamp01(nrAt(2 * refinedLag)) + clamp01(nrAt(3 * refinedLag))) / 2;
  const confidence = clamp01(0.55 * peak + 0.45 * harmonics);

  return { bpm, confidence: Number(confidence.toFixed(3)) };
}

export function estimateBpm(env: Float32Array, hopMs: number = HOP_MS): number {
  return estimateBpmDetailed(env, hopMs).bpm;
}

export function bestPhaseGrid(
  env: Float32Array,
  bpm: number,
  totalMs: number,
  hopMs: number = HOP_MS,
): number[] {
  const beatMs = 60000 / bpm;
  const stepMs = Math.min(4, hopMs / 4);
  const phaseSteps = Math.max(1, Math.round(beatMs / stepMs));

  const envAtMs = (ms: number): number => {
    const pos = ms / hopMs - 0.5;
    if (pos <= 0) {
      return env[0] ?? 0;
    }
    const i0 = Math.floor(pos);
    if (i0 >= env.length - 1) {
      return env[env.length - 1] ?? 0;
    }
    const frac = pos - i0;
    return env[i0] + (env[i0 + 1] - env[i0]) * frac;
  };

  let bestPhaseMs = 0;
  let bestScore = -Infinity;
  for (let p = 0; p < phaseSteps; p++) {
    const phaseMs = p * stepMs;
    let acc = 0;
    for (let t = phaseMs; t < totalMs; t += beatMs) {
      acc += envAtMs(t);
    }
    if (acc > bestScore) {
      bestScore = acc;
      bestPhaseMs = phaseMs;
    }
  }

  const grid: number[] = [];
  for (let t = bestPhaseMs; t < totalMs; t += beatMs) {
    grid.push(Math.round(t));
  }
  return grid;
}

const ONSET_MEDIAN_HALF_MS = 750;
const ONSET_MEDIAN_STRIDE_HOPS = 8;

const ONSET_DELTA_FRACTION = 0.15;

function medianRange(arr: Float32Array, lo: number, hi: number): number {
  const from = Math.max(0, lo);
  const to = Math.min(arr.length, hi);
  if (to <= from) {
    return 0;
  }
  const slice = Float32Array.from(arr.subarray(from, to)).sort();
  return slice[slice.length >> 1] ?? 0;
}

export function pickOnsets(env: Float32Array, hopMs: number = HOP_MS): number[] {
  const n = env.length;
  if (n < 3) {
    return [];
  }

  const delta = ONSET_DELTA_FRACTION * percentile(env, 0.95);
  const halfHops = Math.max(1, Math.round(ONSET_MEDIAN_HALF_MS / hopMs));

  const stride = ONSET_MEDIAN_STRIDE_HOPS;
  const centers: number[] = [];
  for (let c = 0; c < n; c += stride) {
    centers.push(medianRange(env, c - halfHops, c + halfHops + 1));
  }
  const medianAt = (h: number): number => {
    const pos = h / stride;
    const i0 = Math.min(centers.length - 1, Math.floor(pos));
    const i1 = Math.min(centers.length - 1, i0 + 1);
    const t = pos - i0;
    return centers[i0] + (centers[i1] - centers[i0]) * t;
  };

  const onsets: number[] = [];
  const minGapHops = Math.max(1, Math.round(80 / hopMs));
  let lastHop = -minGapHops;
  for (let h = 1; h < n - 1; h++) {
    if (
      env[h] > medianAt(h) + delta &&
      env[h] >= env[h - 1] &&
      env[h] >= env[h + 1] &&
      h - lastHop >= minGapHops
    ) {
      onsets.push(Math.round((h + 0.5) * hopMs));
      lastHop = h;
    }
  }
  return onsets;
}

export function pickDownbeats(
  gridMs: number[],
  strength: Float32Array,
  snareStrength?: Float32Array,
  dropMs?: number,
  hopMs: number = HOP_MS,
): number[] {
  if (gridMs.length < 4) {
    return [];
  }

  const peakNear = (arr: Float32Array, timeMs: number): number => {
    const h = Math.round(timeMs / hopMs - 0.5);
    return Math.max(arr[h - 1] ?? 0, arr[h] ?? 0, arr[h + 1] ?? 0);
  };

  const beatKick = gridMs.map((t) => peakNear(strength, t));
  const beatSnare =
    snareStrength && snareStrength.length > 0
      ? gridMs.map((t) => peakNear(snareStrength, t))
      : null;

  let snareScale = 0;
  if (beatSnare) {
    const kMed = percentile(Float32Array.from(beatKick), 0.75);
    const sMed = percentile(Float32Array.from(beatSnare), 0.75);
    if (kMed > 1e-9 && sMed > 1e-9) {
      snareScale = kMed / sMed;
    }
  }

  const phaseScores: number[] = [];
  for (let p = 0; p < 4; p++) {
    let kAcc = 0;
    let sOnAcc = 0;
    let sOffAcc = 0;
    let count = 0;
    for (let i = p; i < gridMs.length; i += 4) {
      kAcc += beatKick[i];
      if (beatSnare && snareScale > 0) {
        sOnAcc += beatSnare[i] * snareScale;
        const s1 = i + 1 < gridMs.length ? beatSnare[i + 1] * snareScale : 0;
        const s3 = i + 3 < gridMs.length ? beatSnare[i + 3] * snareScale : 0;
        sOffAcc += 0.5 * (s1 + s3);
      }
      count++;
    }
    const meanK = kAcc / Math.max(1, count);
    const meanSOn = sOnAcc / Math.max(1, count);
    const meanSOff = sOffAcc / Math.max(1, count);
    const snareBonus = beatSnare && meanSOff > meanSOn * 1.25 ? 0.35 * (meanSOff - meanSOn) : 0;
    phaseScores.push(meanK + snareBonus);
  }

  let bestPhase = 0;
  let bestScore = -Infinity;
  for (let p = 0; p < 4; p++) {
    if (phaseScores[p] > bestScore) {
      bestScore = phaseScores[p];
      bestPhase = p;
    }
  }

  if (dropMs !== undefined && bestScore > 0) {
    let bestDropDist = Infinity;
    for (let p = 0; p < 4; p++) {
      if (phaseScores[p] < bestScore * 0.95) {
        continue;
      }
      let minDropDist = Infinity;
      for (let i = p; i < gridMs.length; i += 4) {
        const d = Math.abs(gridMs[i] - dropMs);
        if (d < minDropDist) {
          minDropDist = d;
        }
      }
      if (minDropDist <= 140 && minDropDist < bestDropDist) {
        bestDropDist = minDropDist;
        bestPhase = p;
      }
    }
  }
  const downbeats: number[] = [];
  for (let i = bestPhase; i < gridMs.length; i += 4) {
    downbeats.push(gridMs[i]);
  }
  return downbeats;
}

export type DropCandidate = { timeMs: number; score: number };

const DROP_NOVELTY_PRE_LONG_MS = 3_000;
const DROP_NOVELTY_PRE_SHORT_MS = 1_200;
const DROP_PRE_GAP_MS = 80;
const DROP_NOVELTY_POST_MS = 2_400;
const DROP_SUSTAIN_START_MS = 500;
const DROP_REENTRY_FLUX_PRE_MS = 40;
const DROP_REENTRY_FLUX_POST_MS = 200;
const DROP_MIN_START_MS = 1_500;
const DROP_MIN_SPACING_MS = 2_000;
const DROP_MAX_CANDIDATES = 5;
const DROP_TAIL_GUARD_MS = 2_000;

const DROP_MIN_RISE = 0.08;
const DROP_MIN_POST = 0.14;
const DROP_MIN_REL_RISE = 0.18;
const DROP_MIN_SUSTAIN_RATIO = 0.45;
const CARRIED_DROP_MATCH_MS = 500;
const FINE_BAND_REF_FLOOR = 0.1;

export function pickClipDrops(
  bass: Float32Array,
  flux: Float32Array,
  hopMs: number = HOP_MS,
): DropCandidate[] {
  const n = bass.length;
  const startHop = Math.max(1, Math.round(DROP_MIN_START_MS / hopMs));
  const lastHop = n - 1 - Math.round(DROP_TAIL_GUARD_MS / hopMs);
  if (n < 8 || lastHop < startHop) {
    return [];
  }

  const fluxRef = Math.max(percentile(flux, 0.98), 1e-6);

  const preLongHops = Math.max(1, Math.round(DROP_NOVELTY_PRE_LONG_MS / hopMs));
  const preShortHops = Math.max(1, Math.round(DROP_NOVELTY_PRE_SHORT_MS / hopMs));
  const preGapHops = Math.max(1, Math.round(DROP_PRE_GAP_MS / hopMs));
  const postHops = Math.max(1, Math.round(DROP_NOVELTY_POST_MS / hopMs));
  const sustainStartHops = Math.max(1, Math.round(DROP_SUSTAIN_START_MS / hopMs));
  const fluxPreHops = Math.max(0, Math.round(DROP_REENTRY_FLUX_PRE_MS / hopMs));
  const fluxPostHops = Math.max(1, Math.round(DROP_REENTRY_FLUX_POST_MS / hopMs));

  const dropScore = new Float32Array(n);
  let scoreMax = 0;

  for (let t = startHop; t < n; t++) {
    const preEnd = t - preGapHops;
    const preLong = meanRange(bass, t - preLongHops, preEnd);
    const preShort = meanRange(bass, t - preShortHops, preEnd);
    const pre = Math.min(preLong, preShort);
    const post = meanRange(bass, t, t + postHops);
    const sustain = meanRange(bass, t + sustainStartHops, t + postHops);
    const rise = Math.max(0, post - pre);

    if (
      rise < DROP_MIN_RISE ||
      post < DROP_MIN_POST ||
      rise / Math.max(post, 1e-6) < DROP_MIN_REL_RISE ||
      sustain / Math.max(post, 1e-6) < DROP_MIN_SUSTAIN_RATIO
    ) {
      continue;
    }

    const immediatePost = meanRange(bass, t, t + Math.max(2, Math.round(240 / hopMs)));
    const immediateStep = Math.max(0, immediatePost - preShort);
    const reentry = Math.min(1, meanRange(flux, t - fluxPreHops, t + fluxPostHops) / fluxRef);

    const sustainRatio = Math.min(1, sustain / Math.max(post, 1e-6));
    const score =
      rise *
      post *
      (0.45 + 0.55 * sustainRatio) *
      (0.35 + 0.35 * Math.min(1, immediateStep / Math.max(rise, 0.1)) + 0.3 * reentry);

    dropScore[t] = score;
    if (score > scoreMax) {
      scoreMax = score;
    }
  }
  if (scoreMax <= 1e-9) {
    return [];
  }

  const neighHops = Math.max(1, Math.round(1_000 / hopMs));
  const candidates: { hop: number; norm: number }[] = [];
  for (let t = startHop; t <= lastHop; t++) {
    const norm = dropScore[t] / scoreMax;
    if (norm < 0.5) {
      continue;
    }
    let isMax = true;
    for (let j = Math.max(startHop, t - neighHops); j <= Math.min(n - 1, t + neighHops); j++) {
      if (dropScore[j] > dropScore[t]) {
        isMax = false;
        break;
      }
    }
    if (isMax) {
      candidates.push({ hop: t, norm });
    }
  }

  candidates.sort((a, b) => b.norm - a.norm || a.hop - b.hop);
  const minSpacingHops = Math.round(DROP_MIN_SPACING_MS / hopMs);
  const accepted: DropCandidate[] = [];
  for (const c of candidates) {
    if (accepted.length >= DROP_MAX_CANDIDATES) {
      break;
    }
    if (accepted.every((a) => Math.abs(Math.round(a.timeMs / hopMs) - c.hop) >= minSpacingHops)) {
      accepted.push({ score: Number(c.norm.toFixed(4)), timeMs: Math.round(c.hop * hopMs) });
    }
  }
  return accepted;
}

function snapTimeToGrid(timeMs: number, gridMs: number[], maxDeltaMs: number): number {
  let nearest = timeMs;
  let best = maxDeltaMs + 1;
  for (const g of gridMs) {
    const d = Math.abs(g - timeMs);
    if (d < best) {
      best = d;
      nearest = g;
    }
  }
  return best <= maxDeltaMs ? nearest : timeMs;
}

export async function analyzeAudio(
  wavPath: string,
  file: string,
  targetMs: number = TARGET_WINDOW_MS,
): Promise<CosmosAudio> {
  const clampedTargetMs = Math.max(10_000, Math.min(30_000, targetMs));
  const buf = await readFile(wavPath);
  const decoded = decodeWav(buf);

  const bands = computeBands(decoded);
  const hopMs = bands.hopMs;
  const env = onsetEnvelope(bands);

  const totalMs = Math.round(bands.hopCount * hopMs);

  const energyFull = new Float32Array(bands.full);
  const bassFull = new Float32Array(bands.bass);
  const midFull = new Float32Array(bands.mid);
  const trebleFull = new Float32Array(bands.high);
  normalizeInPlace(energyFull);
  normalizeBandsShared([bassFull, midFull, trebleFull]);

  const { bpm, confidence: bpmConfidence } = estimateBpmDetailed(bands.superflux, hopMs);
  const superfluxNorm = new Float32Array(bands.superflux);
  normalizePercentileSoft(superfluxNorm, { gamma: 1, percentile: 0.98 });

  const windowMs = Math.min(clampedTargetMs, totalMs);
  const windowHops = Math.max(1, Math.round(windowMs / hopMs));

  const onsetsAll = pickOnsets(bands.superflux, hopMs);
  const fullGrid = bestPhaseGrid(superfluxNorm, bpm, totalMs, hopMs);

  const fullDrops = pickClipDrops(bassFull, superfluxNorm, hopMs);

  const kickStrength = new Float32Array(bands.hopCount);
  const snareStrength = new Float32Array(bands.hopCount);
  for (let h = 1; h < bands.hopCount; h++) {
    const low = bands.sub[h] + bands.kick[h];
    const lowPrev = bands.sub[h - 1] + bands.kick[h - 1];
    kickStrength[h] = Math.max(0, low - lowPrev);
    snareStrength[h] = Math.max(0, bands.snare[h] - bands.snare[h - 1]);
  }
  const fullDownbeats = pickDownbeats(
    fullGrid,
    kickStrength,
    snareStrength,
    fullDrops[0]?.timeMs,
    hopMs,
  );

  let startMs = 0;
  let selectedFullDrop: DropCandidate | undefined;
  if (fullDrops.length > 0 && windowMs < totalMs) {
    selectedFullDrop = fullDrops[0];
    const bestDropMs = selectedFullDrop.timeMs;
    const barMs = (60_000 / Math.max(60, bpm)) * 4;
    const preRollMs = Math.max(
      2_800,
      Math.min(6_000, Math.round(barMs * 3), Math.round(windowMs * 0.35)),
    );
    const rawStart = Math.max(0, Math.min(bestDropMs - preRollMs, totalMs - windowMs));
    const eligibleDownbeats = fullDownbeats.filter((d) => d <= bestDropMs);
    startMs =
      eligibleDownbeats.length > 0
        ? Math.max(
            0,
            Math.min(
              snapTimeToGrid(rawStart, eligibleDownbeats, Math.round(barMs * 0.5)),
              totalMs - windowMs,
            ),
          )
        : Math.round(rawStart);
  } else {
    let bestStartHop = 0;
    let bestScore = -Infinity;
    const lastStart = Math.max(0, bands.hopCount - windowHops);
    for (let s = 0; s <= lastStart; s++) {
      let energySum = 0;
      let bassSum = 0;
      for (let h = s; h < s + windowHops; h++) {
        energySum += energyFull[h] ?? 0;
        bassSum += bassFull[h] ?? 0;
      }
      const sMs = s * hopMs;
      const eMs = (s + windowHops) * hopMs;
      const onsetCount = onsetsAll.filter((o) => o >= sMs && o < eMs).length;
      const meanEnergy = energySum / windowHops;
      const meanBass = bassSum / windowHops;
      const onsetDensity = onsetCount / (windowMs / 1000);
      const score = meanEnergy + 2 * meanBass + 0.02 * onsetDensity;
      if (score > bestScore) {
        bestScore = score;
        bestStartHop = s;
      }
    }

    const barHops = Math.max(4, Math.round(((60_000 / Math.max(60, bpm)) * 4) / hopMs));
    const snapLo = Math.max(1, bestStartHop - barHops);
    const snapHi = Math.min(env.length - 1, bestStartHop + barHops);
    let strongestRiseHop = bestStartHop;
    let strongestRise = -Infinity;
    for (let h = snapLo; h <= snapHi; h++) {
      const rise = env[h] - env[h - 1];
      if (rise > strongestRise) {
        strongestRise = rise;
        strongestRiseHop = h;
      }
    }
    startMs = Math.round(Math.max(0, Math.min(strongestRiseHop * hopMs - 400, totalMs - windowMs)));
  }

  const durationMs = Math.min(clampedTargetMs, totalMs - startMs);
  const endMs = startMs + durationMs;

  const startHop = Math.round(startMs / hopMs);
  const endHop = Math.min(bands.hopCount, Math.round(endMs / hopMs));

  const slice = (arr: Float32Array): Float32Array => arr.subarray(startHop, endHop);
  const rawDynamicsHint = {
    bass: Number(crestFactor(slice(bands.bass)).toFixed(4)),
    mid: Number(crestFactor(slice(bands.mid)).toFixed(4)),
    treble: Number(crestFactor(slice(bands.high)).toFixed(4)),
  };

  const energyWin = new Float32Array(slice(bands.full));
  const bassWin = new Float32Array(slice(bands.bass));
  const midWin = new Float32Array(slice(bands.mid));
  const trebleWin = new Float32Array(slice(bands.high));
  const fluxWin = new Float32Array(slice(bands.superflux));
  const bandScale = (arr: Float32Array): number => {
    const p = percentile(arr, 0.97);
    if (p > 0) {
      return p;
    }
    let max = 0;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] > max) {
        max = arr[i];
      }
    }
    return max;
  };
  const fineBandMinRef =
    Math.hypot(bandScale(bassWin), bandScale(midWin), bandScale(trebleWin)) * FINE_BAND_REF_FLOOR;
  normalizeInPlace(energyWin);
  normalizeBandsShared([bassWin, midWin, trebleWin]);
  normalizePercentileSoft(fluxWin, { gamma: 0.85, percentile: 0.98 });

  const kickEmph = emphasizeTransients(bands.kick);
  const snareEmph = emphasizeTransients(bands.snare);
  const subWin = new Float32Array(slice(bands.sub));
  const kickWin = new Float32Array(slice(kickEmph));
  const snareWin = new Float32Array(slice(snareEmph));
  const airWin = new Float32Array(slice(bands.air));
  normalizePercentileSoft(subWin, { gamma: 0.75, minRef: fineBandMinRef, percentile: 0.97 });
  normalizePercentileSoft(kickWin, { gamma: 0.75, minRef: fineBandMinRef, percentile: 0.97 });
  normalizePercentileSoft(snareWin, { gamma: 0.75, minRef: fineBandMinRef, percentile: 0.97 });
  normalizePercentileSoft(airWin, { gamma: 0.75, minRef: fineBandMinRef, percentile: 0.97 });

  const toCurve = (win: Float32Array): EnergySample[] =>
    Array.from(win, (v, i) => ({
      energy: Number(v.toFixed(4)),
      timeMs: Math.round((startHop + i) * hopMs - startMs),
    }));
  const energyCurve = toCurve(energyWin);
  const bassCurve = toCurve(bassWin);
  const midCurve = toCurve(midWin);
  const trebleCurve = toCurve(trebleWin);
  const fluxCurve = toCurve(fluxWin);
  const subCurve = toCurve(subWin);
  const kickCurve = toCurve(kickWin);
  const snareCurve = toCurve(snareWin);
  const airCurve = toCurve(airWin);

  const beatGrid = fullGrid.flatMap((t) =>
    t >= startMs && t < endMs ? [Math.round(t - startMs)] : [],
  );

  const onsets = onsetsAll.flatMap((o) =>
    o >= startMs && o < endMs ? [Math.round(o - startMs)] : [],
  );

  const rawDropCandidates = pickClipDrops(bassWin, fluxWin, hopMs);
  let mergedDropCandidates = rawDropCandidates;
  if (selectedFullDrop !== undefined) {
    const relTimeMs = Math.round(selectedFullDrop.timeMs - startMs);
    if (relTimeMs >= 0 && relTimeMs < durationMs) {
      const covered =
        relTimeMs >= DROP_MIN_START_MS &&
        rawDropCandidates.some((c) => Math.abs(c.timeMs - relTimeMs) <= CARRIED_DROP_MATCH_MS);
      if (!covered) {
        const carried: DropCandidate = { score: selectedFullDrop.score, timeMs: relTimeMs };
        mergedDropCandidates = [
          carried,
          ...rawDropCandidates.filter((c) => Math.abs(c.timeMs - relTimeMs) >= DROP_MIN_SPACING_MS),
        ].slice(0, DROP_MAX_CANDIDATES);
      }
    }
  }
  const snappedDrops = mergedDropCandidates.map((c) => {
    const snapped =
      bpmConfidence >= 0.35 && beatGrid.length > 0
        ? snapTimeToGrid(c.timeMs, beatGrid, 220)
        : c.timeMs;
    return { score: c.score, timeMs: snapped };
  });
  const dropMs = snappedDrops[0]?.timeMs;

  const downbeats = fullDownbeats.flatMap((t) =>
    t >= startMs && t < endMs ? [Math.round(t - startMs)] : [],
  );

  return {
    airCurve,
    bassCurve,
    beatGrid,
    bpm: Number(bpm.toFixed(2)),
    bpmConfidence,
    ...(snappedDrops.length > 0 ? { dropCandidates: snappedDrops, dropMs } : {}),
    downbeats,
    durationMs,
    energyCurve,
    file,
    fluxCurve,
    kickCurve,
    midCurve,
    onsets,
    rawDynamicsHint,
    snareCurve,
    startMs,
    subCurve,
    trebleCurve,
  };
}
