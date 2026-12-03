import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  computeBeatState,
  computeHitAtMs,
  computeOnsetPulse,
  DEFAULT_BEAT_DECAY,
  DEFAULT_DOWNBEAT_DECAY,
  DEFAULT_HIT_ONSET_WINDOW_MS,
} from "../remotion/hooks/audio-signals";
import { type CosmosAudio, type EnergySample } from "../remotion/types";

import { extractGrayFrames, extractRgbFrames, type RgbFrames, structuralDelta } from "./frames";
import { fftInPlace } from "./fft";
import { type BeatPullResult, scoreBeatPull } from "./detect-beat-pull";
import { sha256File } from "./ship-gates";
import {
  type IntentBand,
  LIGHT_AXES,
  type RenderIntent,
  SMOOTHED_BANDS,
  STRUCTURAL_AXES,
  TEXTURE_AXES,
  validateRenderIntent,
} from "./intent";

const GATE_W = 48;
const GATE_H = 86;
const FLASH_W = 64;
const FLASH_H = 114;

const FLASH_FIELD_W = Math.round((341 / 1080) * FLASH_W);
const FLASH_FIELD_H = Math.round((256 / 1920) * FLASH_H);
const FLASH_FIELD_STRIDE = 4;

const FLASH_MAGNITUDE = 0.1;
const FLASH_DARK_STATE = 0.8;
const FLASH_DEADBAND = 0.02;
const FLASH_AREA = 0.25;
const FLASH_RATE_MAX = 3;

const RED_SATURATION = 0.8;
const RED_CHROMA_CHANGE = 0.2;

const NULL_N = 200;
const NULL_SEED = 0x9e3779b9;
const ALIVE_PERCENTILE = 95;
const WEAK_PERCENTILE = 80;

const WINDOW_MS = 1000;
const DEAD_ENERGY = 0.6;

const RAW_CREST_FLAT = 1.4;
const LOW_MASS_THRESHOLD = 0.05;
const LOW_MASS_CRUSHED = 0.5;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mean(xs: number[]): number {
  if (xs.length === 0) {
    return 0;
  }
  let s = 0;
  for (const x of xs) {
    s += x;
  }
  return s / xs.length;
}

function pearson(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) {
    return 0;
  }
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const xa = a[i] - ma;
    const xb = b[i] - mb;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  const den = Math.sqrt(da * db);
  if (den <= 1e-12) {
    return 0;
  }
  return num / den;
}

function percentileOf(value: number, dist: number[]): number {
  if (dist.length === 0) {
    return 0;
  }
  let below = 0;
  for (const d of dist) {
    if (d < value) {
      below += 1;
    }
  }
  return (below / dist.length) * 100;
}

function quantile(dist: number[], p: number): number {
  if (dist.length === 0) {
    return 0;
  }
  const sorted = [...dist].sort((x, y) => x - y);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

function sampleCurveAt(curve: EnergySample[], timeMs: number): number {
  if (curve.length === 0) {
    return 0;
  }
  const first = curve[0];
  if (timeMs <= first.timeMs) {
    return first.energy;
  }
  const last = curve[curve.length - 1];
  if (timeMs >= last.timeMs) {
    return last.energy;
  }
  for (let i = 1; i < curve.length; i++) {
    const next = curve[i];
    if (timeMs <= next.timeMs) {
      const prev = curve[i - 1];
      const span = next.timeMs - prev.timeMs;
      if (span <= 0) {
        return next.energy;
      }
      const t = (timeMs - prev.timeMs) / span;
      return prev.energy + (next.energy - prev.energy) * t;
    }
  }
  return last.energy;
}

function resampleToFrames(curve: EnergySample[], frameCount: number, fps: number): number[] {
  const out: number[] = [];
  for (let f = 0; f < frameCount; f++) {
    out.push(sampleCurveAt(curve, (f / fps) * 1000));
  }
  return out;
}

const BAND_SMOOTHING_FRAMES: Record<IntentBand, number> = {
  air: 2,
  bass: 3,
  bassFast: 1,
  beat: 1,
  downbeat: 1,
  drop: 2,
  energy: 3,
  flux: 1,
  hit: 1,
  kickHit: 1,
  mid: 3,
  midFast: 1,
  onset: 1,
  snareHit: 1,
  sub: 3,
  swell: 4,
  treble: 2,
  trebleFast: 1,
};

function sampleBandAtFrames(
  audio: CosmosAudio,
  band: IntentBand,
  frameCount: number,
  fps: number,
): number[] {
  const frameMs = 1000 / Math.max(1, fps);
  switch (band) {
    case "hit":
      return Array.from({ length: frameCount }, (_, f) =>
        computeHitAtMs(audio.beatGrid, audio.onsets, f * frameMs, {
          bpm: audio.bpm,
          frameMs,
        }),
      );
    case "onset":
      if (audio.onsets.length > 0) {
        return Array.from({ length: frameCount }, (_, f) =>
          computeOnsetPulse(audio.onsets, f * frameMs, DEFAULT_HIT_ONSET_WINDOW_MS, frameMs),
        );
      }
      return resampleToFrames(audio.fluxCurve ?? audio.energyCurve, frameCount, fps);
    case "beat":
      if (audio.beatGrid.length > 0) {
        return Array.from(
          { length: frameCount },
          (_, f) =>
            computeBeatState(audio.beatGrid, f * frameMs, {
              bpm: audio.bpm,
              decay: DEFAULT_BEAT_DECAY,
              frameMs,
            }).pulse,
        );
      }
      return resampleToFrames(audio.energyCurve, frameCount, fps);
    case "downbeat": {
      const db =
        audio.downbeats && audio.downbeats.length > 0
          ? audio.downbeats
          : audio.beatGrid.filter((_, idx) => idx % 4 === 0);
      if (db.length > 0) {
        return Array.from(
          { length: frameCount },
          (_, f) =>
            computeBeatState(db, f * frameMs, {
              bpm: audio.bpm,
              decay: DEFAULT_DOWNBEAT_DECAY,
              frameMs,
            }).pulse,
        );
      }
      return resampleToFrames(audio.energyCurve, frameCount, fps);
    }
    default:
      return resampleToFrames(bandCurve(audio, band), frameCount, fps);
  }
}

function bandCurve(audio: CosmosAudio, band: IntentBand): EnergySample[] {
  const baseCurve = audio.energyCurve;
  const durationMs =
    audio.durationMs > 0 ? audio.durationMs : (baseCurve[baseCurve.length - 1]?.timeMs ?? 20000);
  switch (band) {
    case "sub":
      return audio.subCurve ?? audio.bassCurve;
    case "bass":
    case "bassFast":
      return audio.bassCurve;
    case "kickHit":
      return audio.kickCurve ?? audio.bassCurve;
    case "mid":
    case "midFast":
      return audio.midCurve;
    case "snareHit":
      return audio.snareCurve ?? audio.midCurve;
    case "treble":
    case "trebleFast":
      return audio.trebleCurve;
    case "air":
      return audio.airCurve ?? audio.trebleCurve;
    case "flux":
      return audio.fluxCurve ?? [];
    case "swell":
      return baseCurve.map((s) => ({
        energy: 0.6 * sampleCurveAt(audio.bassCurve, s.timeMs) + 0.4 * s.energy,
        timeMs: s.timeMs,
      }));
    case "drop": {
      if (typeof audio.dropMs === "number" && audio.dropMs > 0) {
        return baseCurve.map((s) => {
          const dt = s.timeMs - (audio.dropMs ?? 0);
          const energy = dt < -50 ? 0 : dt < 0 ? (dt + 50) / 50 : Math.exp(-dt / 1800);
          return { energy, timeMs: s.timeMs };
        });
      }
      return baseCurve.map((s, i) => {
        const prev = baseCurve[Math.max(0, i - 10)]?.energy ?? s.energy;
        return { energy: Math.max(0, s.energy - prev), timeMs: s.timeMs };
      });
    }
    case "hit": {
      const stepMs = 20;
      const count = Math.max(2, Math.ceil(durationMs / stepMs) + 1);
      const out: EnergySample[] = [];
      for (let i = 0; i < count; i++) {
        const timeMs = i * stepMs;
        out.push({
          energy: computeHitAtMs(audio.beatGrid, audio.onsets, timeMs),
          timeMs,
        });
      }
      return out;
    }
    case "onset": {
      if (audio.onsets.length === 0) {
        return audio.fluxCurve ?? baseCurve;
      }
      const stepMs = 20;
      const count = Math.max(2, Math.ceil(durationMs / stepMs) + 1);
      const out: EnergySample[] = [];
      for (let i = 0; i < count; i++) {
        const timeMs = i * stepMs;
        out.push({
          energy: computeOnsetPulse(audio.onsets, timeMs, DEFAULT_HIT_ONSET_WINDOW_MS),
          timeMs,
        });
      }
      return out;
    }
    case "beat": {
      if (audio.beatGrid.length === 0) {
        return baseCurve;
      }
      const stepMs = 20;
      const count = Math.max(2, Math.ceil(durationMs / stepMs) + 1);
      const out: EnergySample[] = [];
      for (let i = 0; i < count; i++) {
        const timeMs = i * stepMs;
        out.push({
          energy: computeBeatState(audio.beatGrid, timeMs, DEFAULT_BEAT_DECAY).pulse,
          timeMs,
        });
      }
      return out;
    }
    case "downbeat": {
      const db =
        audio.downbeats && audio.downbeats.length > 0
          ? audio.downbeats
          : audio.beatGrid.filter((_, idx) => idx % 4 === 0);
      if (db.length === 0) {
        return baseCurve;
      }
      const stepMs = 20;
      const count = Math.max(2, Math.ceil(durationMs / stepMs) + 1);
      const out: EnergySample[] = [];
      for (let i = 0; i < count; i++) {
        const timeMs = i * stepMs;
        out.push({
          energy: computeBeatState(db, timeMs, DEFAULT_DOWNBEAT_DECAY).pulse,
          timeMs,
        });
      }
      return out;
    }
    case "energy":
    default:
      return baseCurve;
  }
}

function lagFramesFor(band: IntentBand): number {
  return Math.max(0, Math.round(BAND_SMOOTHING_FRAMES[band]));
}

export type FlashSafetyResult = {
  deterministic: true;
  hard: true;
  unsafe: boolean;
  verdict: "safe" | "unsafe";
  maxGeneralFlashesPerSec: number;
  maxRedFlashesPerSec: number;
  rawFlashesPerSec: number;
  worstWindowArea: number;
  worstWindowStartMs: number;
  grainFloor: number;
  aaaStricterFlag: boolean;
};

function srgbToLinear(c8: number): number {
  const c = c8 / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function uvPrime(r: number, g: number, b: number): { u: number; v: number } {
  const rl = srgbToLinear(r);
  const gl = srgbToLinear(g);
  const bl = srgbToLinear(b);
  const X = 0.4124 * rl + 0.3576 * gl + 0.1805 * bl;
  const Y = 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
  const Z = 0.0193 * rl + 0.1192 * gl + 0.9505 * bl;
  const den = X + 15 * Y + 3 * Z;
  if (den <= 1e-9) {
    return { u: 0, v: 0 };
  }
  return { u: (4 * X) / den, v: (9 * Y) / den };
}

type FlashPerPixel = {
  width: number;
  height: number;

  lum: Float32Array[];

  red: Float32Array[];

  u: Float32Array[];

  v: Float32Array[];

  meanL: number[];

  meanRed: number[];
};

function decodeFlashFrames(rgb: RgbFrames): FlashPerPixel {
  const { width, height, frames } = rgb;
  const pixels = width * height;
  const lum: Float32Array[] = [];
  const red: Float32Array[] = [];
  const u: Float32Array[] = [];
  const v: Float32Array[] = [];
  const meanL: number[] = [];
  const meanRed: number[] = [];

  for (const frame of frames) {
    const fl = new Float32Array(pixels);
    const fr = new Float32Array(pixels);
    const fu = new Float32Array(pixels);
    const fv = new Float32Array(pixels);
    let sumL = 0;
    let sumRed = 0;
    for (let p = 0; p < pixels; p++) {
      const r = frame[p * 3];
      const g = frame[p * 3 + 1];
      const b = frame[p * 3 + 2];
      const L = relLuminance(r, g, b);
      fl[p] = L;
      sumL += L;
      const total = r + g + b;
      const sat = total > 1e-6 ? r / total : 0;
      const isRed = sat >= RED_SATURATION ? 1 : 0;
      fr[p] = isRed;
      sumRed += isRed;
      const { u: up, v: vp } = uvPrime(r, g, b);
      fu[p] = up;
      fv[p] = vp;
    }
    lum.push(fl);
    red.push(fr);
    u.push(fu);
    v.push(fv);
    meanL.push(sumL / pixels);
    meanRed.push(sumRed / pixels);
  }

  return { height, lum, meanL, meanRed, red, u, v, width };
}

type Extremum = { frame: number; value: number };

function extremaWithDeadband(series: number[], deadband: number): Extremum[] {
  const n = series.length;
  if (n === 0) {
    return [];
  }
  const out: Extremum[] = [{ frame: 0, value: series[0] }];
  let lastExt = series[0];
  let dir = 0;
  let minVal = series[0];
  let minFrame = 0;
  let maxVal = series[0];
  let maxFrame = 0;

  for (let i = 1; i < n; i++) {
    const x = series[i];
    if (dir === 0) {
      if (x - minVal > deadband) {
        out[0] = { frame: minFrame, value: minVal };
        out.push({ frame: i, value: x });
        lastExt = x;
        dir = 1;
      } else if (maxVal - x > deadband) {
        out[0] = { frame: maxFrame, value: maxVal };
        out.push({ frame: i, value: x });
        lastExt = x;
        dir = -1;
      } else {
        if (x <= minVal) {
          minVal = x;
          minFrame = i;
        }
        if (x >= maxVal) {
          maxVal = x;
          maxFrame = i;
        }
      }
    } else if (dir > 0) {
      if (x > lastExt) {
        lastExt = x;
        out[out.length - 1] = { frame: i, value: x };
      } else if (lastExt - x > deadband) {
        out.push({ frame: i, value: x });
        lastExt = x;
        dir = -1;
      }
    } else if (x < lastExt) {
      lastExt = x;
      out[out.length - 1] = { frame: i, value: x };
    } else if (x - lastExt > deadband) {
      out.push({ frame: i, value: x });
      lastExt = x;
      dir = 1;
    }
  }
  return out;
}

type FlashEvent = {
  startFrame: number;
  midFrame: number;
  endFrame: number;
  peakFrame: number;
  valleyFrame: number;
  risingFirst: boolean;
  magnitude: number;
};

function countFlashes(series: number[], mag: number, darkLimit: number): FlashEvent[] {
  const ext = extremaWithDeadband(series, FLASH_DEADBAND);
  const flashes: FlashEvent[] = [];

  for (let i = 2; i < ext.length;) {
    const a = ext[i - 2];
    const b = ext[i - 1];
    const c = ext[i];
    const t1 = Math.abs(b.value - a.value);
    const t2 = Math.abs(c.value - b.value);
    const opposing = Math.sign(b.value - a.value) === -Math.sign(c.value - b.value);
    const darker1 = Math.min(a.value, b.value);
    const darker2 = Math.min(b.value, c.value);
    if (opposing && t1 >= mag && t2 >= mag && darker1 < darkLimit && darker2 < darkLimit) {
      const risingFirst = b.value >= a.value;
      flashes.push({
        endFrame: c.frame,
        magnitude: Math.min(t1, t2),
        midFrame: b.frame,
        peakFrame: risingFirst ? b.frame : a.frame,
        risingFirst,
        startFrame: a.frame,
        valleyFrame: risingFirst ? c.frame : b.frame,
      });
      i += 2;
    } else {
      i += 1;
    }
  }
  return flashes;
}

function maxFlashesPerSecond(flashes: FlashEvent[], fps: number): number {
  if (flashes.length === 0) {
    return 0;
  }
  const windowFrames = Math.max(1, Math.round((WINDOW_MS / 1000) * fps));
  let max = 0;
  for (const anchor of flashes) {
    let count = 0;
    for (const f of flashes) {
      if (f.midFrame >= anchor.midFrame && f.midFrame < anchor.midFrame + windowFrames) {
        count += 1;
      }
    }
    if (count > max) {
      max = count;
    }
  }
  return max;
}

function windowStarts(extent: number, size: number, stride: number): number[] {
  const maxStart = Math.max(0, extent - size);
  const starts: number[] = [];
  for (let pos = 0; pos <= maxStart; pos += Math.max(1, stride)) {
    starts.push(pos);
  }
  if (starts.length === 0 || starts[starts.length - 1] !== maxStart) {
    starts.push(maxStart);
  }
  return starts;
}

function buildIntegralImage(plane: Float32Array, width: number, height: number): Float64Array {
  const stride = width + 1;
  const sat = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const planeRow = y * width;
    const satRow = (y + 1) * stride;
    const prevRow = y * stride;
    for (let x = 0; x < width; x++) {
      rowSum += plane[planeRow + x];
      sat[satRow + x + 1] = sat[prevRow + x + 1] + rowSum;
    }
  }
  return sat;
}

function rectMean(
  sat: Float64Array,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  const stride = width + 1;
  const x1 = x0 + w;
  const y1 = y0 + h;
  const sum =
    sat[y1 * stride + x1] - sat[y0 * stride + x1] - sat[y1 * stride + x0] + sat[y0 * stride + x0];
  return sum / Math.max(1, w * h);
}

function sampleFrameRange(from: number, to: number): number[] {
  if (to <= from) {
    return [from];
  }
  const span = to - from;
  if (span <= 90) {
    const out: number[] = [];
    for (let f = from; f <= to; f++) {
      out.push(f);
    }
    return out;
  }
  const stride = Math.max(1, Math.floor(span / 45));
  const out: number[] = [];
  for (let f = from; f < to; f += stride) {
    out.push(f);
  }
  out.push(to);
  return out;
}

function windowDirectedFlashFractionAt(
  fromLum: Float32Array,
  toLum: Float32Array,
  rising: boolean,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  let flashing = 0;
  let total = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const idx = y * width + x;
      const a = fromLum[idx];
      const b = toLum[idx];
      const diff = rising ? b - a : a - b;
      const darker = rising ? a : b;
      if (diff >= FLASH_MAGNITUDE && darker < FLASH_DARK_STATE) {
        flashing += 1;
      }
      total += 1;
    }
  }
  return total > 0 ? flashing / total : 0;
}

function windowOpposingFlashFractionAt(
  startLum: Float32Array,
  midLum: Float32Array,
  endLum: Float32Array,
  risingFirst: boolean,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  let flashing = 0;
  let total = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const idx = y * width + x;
      const a = startLum[idx];
      const m = midLum[idx];
      const c = endLum[idx];
      if (risingFirst) {
        if (
          m - a >= FLASH_MAGNITUDE &&
          a < FLASH_DARK_STATE &&
          m - c >= FLASH_MAGNITUDE &&
          c < FLASH_DARK_STATE
        ) {
          flashing += 1;
        }
      } else if (
        a - m >= FLASH_MAGNITUDE &&
        m < FLASH_DARK_STATE &&
        c - m >= FLASH_MAGNITUDE &&
        m < FLASH_DARK_STATE
      ) {
        flashing += 1;
      }
      total += 1;
    }
  }
  return total > 0 ? flashing / total : 0;
}

function windowFlashFractionAt(
  lum: Float32Array[],
  flash: FlashEvent,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  const { startFrame, midFrame, endFrame, risingFirst } = flash;
  const t1Frames = sampleFrameRange(Math.min(endFrame, startFrame + 1), midFrame);
  const t2Frames = sampleFrameRange(midFrame, Math.max(midFrame, endFrame - 1));
  const spanFrames = sampleFrameRange(
    Math.min(endFrame, startFrame + 1),
    Math.max(startFrame, endFrame - 1),
  );

  let maxT1 = 0;
  for (const f of t1Frames) {
    const frac = risingFirst
      ? windowDirectedFlashFractionAt(lum[startFrame], lum[f], true, width, x0, y0, w, h)
      : windowDirectedFlashFractionAt(lum[f], lum[midFrame], false, width, x0, y0, w, h);
    if (frac > maxT1) {
      maxT1 = frac;
    }
  }

  let maxT2 = 0;
  for (const f of t2Frames) {
    const frac = risingFirst
      ? windowDirectedFlashFractionAt(lum[f], lum[endFrame], false, width, x0, y0, w, h)
      : windowDirectedFlashFractionAt(lum[midFrame], lum[f], true, width, x0, y0, w, h);
    if (frac > maxT2) {
      maxT2 = frac;
    }
  }

  let best = Math.min(maxT1, maxT2);
  for (const f of spanFrames) {
    const frac = windowOpposingFlashFractionAt(
      lum[startFrame],
      lum[f],
      lum[endFrame],
      risingFirst,
      width,
      x0,
      y0,
      w,
      h,
    );
    if (frac > best) {
      best = frac;
    }
  }
  return best;
}

function windowDirectedRedFractionAt(
  fromRed: Float32Array,
  toRed: Float32Array,
  fromU: Float32Array,
  fromV: Float32Array,
  toU: Float32Array,
  toV: Float32Array,
  rising: boolean,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  let flashing = 0;
  let total = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const idx = y * width + x;
      const matchesDir = rising ? toRed[idx] > fromRed[idx] : fromRed[idx] > toRed[idx];
      if (matchesDir) {
        const chromaDiff = Math.hypot(toU[idx] - fromU[idx], toV[idx] - fromV[idx]);
        if (chromaDiff > RED_CHROMA_CHANGE) {
          flashing += 1;
        }
      }
      total += 1;
    }
  }
  return total > 0 ? flashing / total : 0;
}

function windowOpposingRedFractionAt(
  startRed: Float32Array,
  midRed: Float32Array,
  endRed: Float32Array,
  startU: Float32Array,
  startV: Float32Array,
  midU: Float32Array,
  midV: Float32Array,
  endU: Float32Array,
  endV: Float32Array,
  risingFirst: boolean,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  let flashing = 0;
  let total = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const idx = y * width + x;
      const matchesDir = risingFirst
        ? midRed[idx] > startRed[idx] && midRed[idx] > endRed[idx]
        : startRed[idx] > midRed[idx] && endRed[idx] > midRed[idx];
      if (matchesDir) {
        const diff1 = Math.hypot(midU[idx] - startU[idx], midV[idx] - startV[idx]);
        const diff2 = Math.hypot(midU[idx] - endU[idx], midV[idx] - endV[idx]);
        if (diff1 > RED_CHROMA_CHANGE && diff2 > RED_CHROMA_CHANGE) {
          flashing += 1;
        }
      }
      total += 1;
    }
  }
  return total > 0 ? flashing / total : 0;
}

function windowRedFractionAt(
  red: Float32Array[],
  u: Float32Array[],
  v: Float32Array[],
  flash: FlashEvent,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  const { startFrame, midFrame, endFrame, risingFirst } = flash;
  const t1Frames = sampleFrameRange(Math.min(endFrame, startFrame + 1), midFrame);
  const t2Frames = sampleFrameRange(midFrame, Math.max(midFrame, endFrame - 1));
  const spanFrames = sampleFrameRange(
    Math.min(endFrame, startFrame + 1),
    Math.max(startFrame, endFrame - 1),
  );

  let maxT1 = 0;
  for (const f of t1Frames) {
    const frac = risingFirst
      ? windowDirectedRedFractionAt(
          red[startFrame],
          red[f],
          u[startFrame],
          v[startFrame],
          u[f],
          v[f],
          true,
          width,
          x0,
          y0,
          w,
          h,
        )
      : windowDirectedRedFractionAt(
          red[f],
          red[midFrame],
          u[f],
          v[f],
          u[midFrame],
          v[midFrame],
          false,
          width,
          x0,
          y0,
          w,
          h,
        );
    if (frac > maxT1) {
      maxT1 = frac;
    }
  }

  let maxT2 = 0;
  for (const f of t2Frames) {
    const frac = risingFirst
      ? windowDirectedRedFractionAt(
          red[f],
          red[endFrame],
          u[f],
          v[f],
          u[endFrame],
          v[endFrame],
          false,
          width,
          x0,
          y0,
          w,
          h,
        )
      : windowDirectedRedFractionAt(
          red[midFrame],
          red[f],
          u[midFrame],
          v[midFrame],
          u[f],
          v[f],
          true,
          width,
          x0,
          y0,
          w,
          h,
        );
    if (frac > maxT2) {
      maxT2 = frac;
    }
  }

  let best = Math.min(maxT1, maxT2);
  for (const f of spanFrames) {
    const frac = windowOpposingRedFractionAt(
      red[startFrame],
      red[f],
      red[endFrame],
      u[startFrame],
      v[startFrame],
      u[f],
      v[f],
      u[endFrame],
      v[endFrame],
      risingFirst,
      width,
      x0,
      y0,
      w,
      h,
    );
    if (frac > best) {
      best = frac;
    }
  }
  return best;
}

function worstWindowFlashFraction(
  lum: Float32Array[],
  flash: FlashEvent,
  width: number,
  height: number,
): number {
  const fieldW = Math.min(width, Math.max(1, FLASH_FIELD_W));
  const fieldH = Math.min(height, Math.max(1, FLASH_FIELD_H));
  const xs = windowStarts(width, fieldW, FLASH_FIELD_STRIDE);
  const ys = windowStarts(height, fieldH, FLASH_FIELD_STRIDE);
  let worst = 0;
  for (const y0 of ys) {
    for (const x0 of xs) {
      const frac = windowFlashFractionAt(lum, flash, width, x0, y0, fieldW, fieldH);
      if (frac > worst) {
        worst = frac;
      }
    }
  }
  return worst;
}

function grainFloor(perFrame: FlashPerPixel): number {
  const stds: number[] = [];
  for (let f = 0; f < perFrame.lum.length; f++) {
    const arr = perFrame.lum[f];
    const m = perFrame.meanL[f];
    let s = 0;
    for (let p = 0; p < arr.length; p++) {
      const d = arr[p] - m;
      s += d * d;
    }
    stds.push(Math.sqrt(s / arr.length));
  }
  if (stds.length === 0) {
    return 0;
  }
  const sorted = [...stds].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export function scoreFlashSafety(rgb: RgbFrames): FlashSafetyResult {
  const perFrame = decodeFlashFrames(rgb);
  const fps = rgb.fps;
  const { width, height, lum, red, u, v, meanL, meanRed } = perFrame;
  const n = lum.length;

  const fieldW = Math.min(width, Math.max(1, FLASH_FIELD_W));
  const fieldH = Math.min(height, Math.max(1, FLASH_FIELD_H));
  const xs = windowStarts(width, fieldW, FLASH_FIELD_STRIDE);
  const ys = windowStarts(height, fieldH, FLASH_FIELD_STRIDE);

  const lumSats = lum.map((plane) => buildIntegralImage(plane, width, height));
  const redSats = red.map((plane) => buildIntegralImage(plane, width, height));

  let worstWindowArea = 0;
  let worstWindowStartMs = 0;

  const globalGeneralFlashes = countFlashes(meanL, FLASH_MAGNITUDE, FLASH_DARK_STATE);
  const globalAreaQualified: FlashEvent[] = [];
  for (const flash of globalGeneralFlashes) {
    const frac = worstWindowFlashFraction(lum, flash, width, height);
    if (frac >= FLASH_AREA) {
      globalAreaQualified.push(flash);
    }
    if (frac > worstWindowArea) {
      worstWindowArea = frac;
      worstWindowStartMs = Math.round((flash.midFrame / fps) * 1000);
    }
  }
  let maxGeneral = maxFlashesPerSecond(globalAreaQualified, fps);

  const globalRedCandidates = countFlashes(meanRed, FLASH_MAGNITUDE, 1.0);
  const globalRedQualified: FlashEvent[] = [];
  for (const flash of globalRedCandidates) {
    const frac = worstWindowRedFraction(red, u, v, flash, width, height);
    if (frac >= FLASH_AREA) {
      globalRedQualified.push(flash);
    }
    if (frac > worstWindowArea) {
      worstWindowArea = frac;
      worstWindowStartMs = Math.round((flash.midFrame / fps) * 1000);
    }
  }
  let maxRed = maxFlashesPerSecond(globalRedQualified, fps);

  const winLumSeries = Array.from<number>({ length: n }).fill(0);
  const winRedSeries = Array.from<number>({ length: n }).fill(0);
  for (const y0 of ys) {
    for (const x0 of xs) {
      for (let f = 0; f < n; f++) {
        winLumSeries[f] = rectMean(lumSats[f], width, x0, y0, fieldW, fieldH);
        winRedSeries[f] = rectMean(redSats[f], width, x0, y0, fieldW, fieldH);
      }

      const localGen = countFlashes(winLumSeries, FLASH_MAGNITUDE, FLASH_DARK_STATE);
      if (localGen.length > 0) {
        const localQualified: FlashEvent[] = [];
        for (const flash of localGen) {
          const frac = windowFlashFractionAt(lum, flash, width, x0, y0, fieldW, fieldH);
          if (frac >= FLASH_AREA) {
            localQualified.push(flash);
          }
          if (frac > worstWindowArea) {
            worstWindowArea = frac;
            worstWindowStartMs = Math.round((flash.midFrame / fps) * 1000);
          }
        }
        const rate = maxFlashesPerSecond(localQualified, fps);
        if (rate > maxGeneral) {
          maxGeneral = rate;
        }
      }

      const localRed = countFlashes(winRedSeries, FLASH_MAGNITUDE, 1.0);
      if (localRed.length > 0) {
        const localRedQual: FlashEvent[] = [];
        for (const flash of localRed) {
          const frac = windowRedFractionAt(red, u, v, flash, width, x0, y0, fieldW, fieldH);
          if (frac >= FLASH_AREA) {
            localRedQual.push(flash);
          }
          if (frac > worstWindowArea) {
            worstWindowArea = frac;
            worstWindowStartMs = Math.round((flash.midFrame / fps) * 1000);
          }
        }
        const rate = maxFlashesPerSecond(localRedQual, fps);
        if (rate > maxRed) {
          maxRed = rate;
        }
      }
    }
  }

  const rawFlashes = countFlashes(meanL, FLASH_DEADBAND, 1.0);
  const rawFlashesPerSec = maxFlashesPerSecond(rawFlashes, fps);

  const unsafe =
    (maxGeneral > FLASH_RATE_MAX || maxRed > FLASH_RATE_MAX) && worstWindowArea >= FLASH_AREA;

  return {
    aaaStricterFlag: rawFlashesPerSec > FLASH_RATE_MAX,
    deterministic: true,
    grainFloor: grainFloor(perFrame),
    hard: true,
    maxGeneralFlashesPerSec: maxGeneral,
    maxRedFlashesPerSec: maxRed,
    rawFlashesPerSec,
    unsafe,
    verdict: unsafe ? "unsafe" : "safe",
    worstWindowArea,
    worstWindowStartMs,
  };
}

function worstWindowRedFraction(
  red: Float32Array[],
  u: Float32Array[],
  v: Float32Array[],
  flash: FlashEvent,
  width: number,
  height: number,
): number {
  const fieldW = Math.min(width, Math.max(1, FLASH_FIELD_W));
  const fieldH = Math.min(height, Math.max(1, FLASH_FIELD_H));
  const xs = windowStarts(width, fieldW, FLASH_FIELD_STRIDE);
  const ys = windowStarts(height, fieldH, FLASH_FIELD_STRIDE);
  let worst = 0;
  for (const y0 of ys) {
    for (const x0 of xs) {
      const frac = windowRedFractionAt(red, u, v, flash, width, x0, y0, fieldW, fieldH);
      if (frac > worst) {
        worst = frac;
      }
    }
  }
  return worst;
}

export type CouplingResult = {
  deterministic: true;
  hard: false;

  coupling: number;

  couplingZ: number;

  couplingPercentile: number;
  headlineBand: IntentBand;

  intentDeclaredBand: IntentBand | null;
  lagFrames: number;
  lagMs: number;

  diagnostics: { energy: number; bass: number; flux: number };
  pictureActivity: number;
  verdict: "alive" | "weak" | "dead";
  nullDesc: string;
  deadZones: DeadZone[];
  attribution: CouplingAttribution;

  provisionalThresholds: { alive: number; weak: number };
};

export type DeadZone = {
  startMs: number;
  endMs: number;
  audioEnergy: number;
  coupling: number;
  overlapsDrop: boolean;
};

export type CouplingAttribution = {
  attributedLayer: 1 | 2 | null;
  reason: string;
  lowMassTail: number;
  rawCrest: number | null;
};

function detrendLinear(series: number[]): number[] {
  const n = series.length;
  if (n < 3) {
    return [...series];
  }
  const mx = (n - 1) / 2;
  let my = 0;
  for (let i = 0; i < n; i++) {
    my += series[i];
  }
  my /= n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - mx;
    num += dx * (series[i] - my);
    den += dx * dx;
  }
  const slope = den > 1e-12 ? num / den : 0;
  const intercept = my - slope * mx;
  const out = Array.from<number>({ length: n });
  for (let i = 0; i < n; i++) {
    out[i] = series[i] - (intercept + slope * i);
  }
  return out;
}

function absDerivative(series: number[]): number[] {
  const n = series.length;
  if (n === 0) {
    return [];
  }
  const out = Array.from<number>({ length: n });
  out[0] = n > 1 ? Math.abs(series[1] - series[0]) : 0;
  for (let i = 1; i < n; i++) {
    out[i] = Math.abs(series[i] - series[i - 1]);
  }
  return out;
}

function laggedPearsonSigned(visual: number[], audio: number[], lag: number): number {
  const n = Math.min(visual.length, audio.length);
  if (n < 4) {
    return 0;
  }
  const start = Math.max(0, lag);
  const end = Math.min(n, n + lag);
  if (end - start < 4) {
    return 0;
  }
  const a: number[] = [];
  const b: number[] = [];
  for (let f = start; f < end; f++) {
    a.push(visual[f]);
    b.push(audio[f - lag]);
  }
  return pearson(a, b);
}

function phaseRandomize(series: number[], rng: () => number): number[] {
  const n = series.length;
  if (n < 4) {
    return [...series];
  }
  let m = 1;
  while (m < n) {
    m <<= 1;
  }
  const re = new Float64Array(m);
  const im = new Float64Array(m);
  for (let i = 0; i < n; i++) {
    re[i] = series[i];
  }
  fftInPlace(re, im);
  for (let k = 1; k < m / 2; k++) {
    const phi = rng() * Math.PI * 2;
    const c = Math.cos(phi);
    const s = Math.sin(phi);
    const r = re[k];
    const j = im[k];
    re[k] = r * c - j * s;
    im[k] = r * s + j * c;
    re[m - k] = re[k];
    im[m - k] = -im[k];
  }
  for (let k = 0; k < m; k++) {
    im[k] = -im[k];
  }
  fftInPlace(re, im);
  const out = Array.from<number>({ length: n });
  const invM = 1 / m;
  for (let i = 0; i < n; i++) {
    out[i] = re[i] * invM;
  }
  return out;
}

function lagWindowForFps(fps: number): { minLag: number; maxLag: number } {
  const minLag = -Math.max(1, Math.round(fps * 0.067));
  const maxLag = Math.max(2, Math.round(fps * 0.2));
  return { maxLag, minLag };
}

function bestCouplingScore(
  deltaDetrended: number[],
  meanLDetrended: number[] | null,
  audioDetrended: number[],
  audioDerivDetrended: number[],
  minLag: number,
  maxLag: number,
  preferLight: boolean,
): { r: number; bestLag: number } {
  const useLight =
    preferLight && meanLDetrended !== null && meanLDetrended.length >= deltaDetrended.length;
  const visual = useLight ? meanLDetrended : deltaDetrended;
  let bestR = -2;
  let bestLag = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const rLevel = laggedPearsonSigned(visual, audioDetrended, lag);
    const rDeriv = laggedPearsonSigned(visual, audioDerivDetrended, lag);
    const r = Math.max(rLevel, rDeriv);
    if (r > bestR) {
      bestR = r;
      bestLag = lag;
    }
  }
  return { bestLag, r: bestR > -1.5 ? bestR : 0 };
}

function phaseRandomizedNull(
  deltaDetrended: number[],
  meanLDetrended: number[] | null,
  audioDetrended: number[],
  fps: number,
  preferLight: boolean,
  seedOffset = 0,
): number[] {
  const { minLag, maxLag } = lagWindowForFps(fps);
  const rng = mulberry32((NULL_SEED + seedOffset) >>> 0);
  const dist: number[] = [];
  for (let i = 0; i < NULL_N; i++) {
    const surr = phaseRandomize(audioDetrended, rng);
    const surrDet = detrendLinear(surr);
    const surrDerivDet = detrendLinear(absDerivative(surr));
    dist.push(
      bestCouplingScore(
        deltaDetrended,
        meanLDetrended,
        surrDet,
        surrDerivDet,
        minLag,
        maxLag,
        preferLight,
      ).r,
    );
  }
  return dist;
}

export type CouplingInput = {
  delta: number[];
  meanL?: number[];
  audio: CosmosAudio;
  fps: number;
  intent: RenderIntent | null;
};

export function scoreCoupling(input: CouplingInput): CouplingResult {
  const { delta, meanL, audio, fps, intent } = input;

  let intentDeclaredBand: IntentBand | null = null;
  let preferLight = false;
  if (intent) {
    const structuralBinding = intent.bindings.find((bnd) => STRUCTURAL_AXES.includes(bnd.axis));
    if (structuralBinding) {
      intentDeclaredBand = structuralBinding.band;
    } else {
      const lightBinding = intent.bindings.find((bnd) => LIGHT_AXES.includes(bnd.axis));
      if (lightBinding) {
        intentDeclaredBand = lightBinding.band;
        preferLight = true;
      }
    }
  }
  const headlineBand: IntentBand = intentDeclaredBand ?? "energy";

  const curveFull = sampleBandAtFrames(audio, headlineBand, delta.length, fps);
  const deltaDet = detrendLinear(delta);
  const meanLDet =
    meanL && meanL.length >= delta.length ? detrendLinear(meanL.slice(0, delta.length)) : null;
  const curveDet = detrendLinear(curveFull);
  const curveDerivDet = detrendLinear(absDerivative(curveFull));
  const { minLag, maxLag } = lagWindowForFps(fps);

  const obs = bestCouplingScore(
    deltaDet,
    meanLDet,
    curveDet,
    curveDerivDet,
    minLag,
    maxLag,
    preferLight,
  );
  const coupling = obs.r;
  const lag = obs.bestLag;
  const lagMs = Math.round((lag / fps) * 1000);

  const eCurve = resampleToFrames(audio.energyCurve, delta.length, fps);
  const bCurve = resampleToFrames(audio.bassCurve, delta.length, fps);
  const fCurve = resampleToFrames(audio.fluxCurve ?? [], delta.length, fps);
  const diagnostics = {
    bass: bestCouplingScore(
      deltaDet,
      meanLDet,
      detrendLinear(bCurve),
      detrendLinear(absDerivative(bCurve)),
      minLag,
      maxLag,
      false,
    ).r,
    energy: bestCouplingScore(
      deltaDet,
      meanLDet,
      detrendLinear(eCurve),
      detrendLinear(absDerivative(eCurve)),
      minLag,
      maxLag,
      false,
    ).r,
    flux: bestCouplingScore(
      deltaDet,
      meanLDet,
      detrendLinear(fCurve),
      detrendLinear(absDerivative(fCurve)),
      minLag,
      maxLag,
      false,
    ).r,
  };

  const nullDist = phaseRandomizedNull(deltaDet, meanLDet, curveDet, fps, preferLight, 0);
  const nullMean = mean(nullDist);
  let nullVar = 0;
  for (const x of nullDist) {
    nullVar += (x - nullMean) ** 2;
  }
  nullVar /= Math.max(1, nullDist.length);
  const nullStd = Math.sqrt(nullVar);
  const couplingZ = nullStd > 1e-9 ? (coupling - nullMean) / nullStd : 0;
  const couplingPercentile = percentileOf(coupling, nullDist);

  const aliveCut = quantile(nullDist, ALIVE_PERCENTILE);
  const weakCut = quantile(nullDist, WEAK_PERCENTILE);

  let verdict: "alive" | "weak" | "dead";
  if (coupling > 1e-6 && couplingPercentile >= ALIVE_PERCENTILE) {
    verdict = "alive";
  } else if (coupling > 1e-6 && couplingPercentile >= WEAK_PERCENTILE) {
    verdict = "weak";
  } else {
    verdict = "dead";
  }

  const pictureActivity = mean(delta);

  const deadZones = findDeadZones(delta, eCurve, headlineBand, fps, intent, aliveCut);

  const attribution = attribute(
    couplingZ,
    couplingPercentile,
    curveFull,
    audio.rawDynamicsHint,
    headlineBand,
  );

  return {
    attribution,
    coupling,
    couplingPercentile,
    couplingZ,
    deadZones,
    deterministic: true,
    diagnostics,
    hard: false,
    headlineBand,
    intentDeclaredBand,
    lagFrames: lag,
    lagMs,
    nullDesc: `detrended phase-randomized FFT (lag [${minLag}..+${maxLag}]f, level+|da/dt|), mulberry32 seed=0x${NULL_SEED.toString(16)}, N=${NULL_N}; alive>=P${ALIVE_PERCENTILE} (~${100 - ALIVE_PERCENTILE}% FP), weak>=P${WEAK_PERCENTILE}`,
    pictureActivity,
    provisionalThresholds: { alive: aliveCut, weak: weakCut },
    verdict,
  };
}

function findDeadZones(
  delta: number[],
  eCurve: number[],
  headlineBand: IntentBand,
  fps: number,
  intent: RenderIntent | null,
  aliveCut: number,
): DeadZone[] {
  const windowFrames = Math.max(2, Math.round((WINDOW_MS / 1000) * fps));
  const zones: DeadZone[] = [];
  const lag = lagFramesFor(headlineBand);
  for (let start = 0; start + windowFrames <= delta.length; start += windowFrames) {
    const end = start + windowFrames;
    const winDelta = delta.slice(start, end);
    const winCurve = eCurve.slice(start, end);
    const audioEnergy = mean(winCurve);
    if (audioEnergy < DEAD_ENERGY) {
      continue;
    }
    const maxLag = Math.min(lag, windowFrames - 4);
    const winCoupling = Math.max(
      laggedPearsonSigned(winDelta, winCurve, maxLag),
      laggedPearsonSigned(winDelta, absDerivative(winCurve), maxLag),
    );
    if (winCoupling < aliveCut) {
      const startMs = Math.round((start / fps) * 1000);
      const endMs = Math.round((end / fps) * 1000);
      const overlapsDrop =
        intent !== null && intent.dropMs >= startMs - 500 && intent.dropMs <= endMs + 1000;
      zones.push({ audioEnergy, coupling: winCoupling, endMs, overlapsDrop, startMs });
    }
  }
  return zones;
}

function highMassCeiling(curve: number[]): number {
  if (curve.length === 0) {
    return 0;
  }
  let max = 0;
  for (const x of curve) {
    if (x > max) {
      max = x;
    }
  }
  if (max <= 1e-9) {
    return 0;
  }
  const ceil = 0.95 * max;
  let above = 0;
  for (const x of curve) {
    if (x >= ceil) {
      above += 1;
    }
  }
  return above / curve.length;
}

function clipCurveCrest(curve: number[]): number {
  if (curve.length === 0) {
    return 0;
  }
  let max = 0;
  let sumSq = 0;
  for (const x of curve) {
    if (x > max) {
      max = x;
    }
    sumSq += x * x;
  }
  const rms = Math.sqrt(sumSq / curve.length);
  return rms > 1e-9 ? max / rms : 0;
}

function attribute(
  couplingZ: number,
  couplingPercentile: number,
  curve: number[],
  rawHint: CosmosAudio["rawDynamicsHint"],
  headlineBand: IntentBand,
): CouplingAttribution {
  if (couplingPercentile >= ALIVE_PERCENTILE) {
    return {
      attributedLayer: null,
      lowMassTail: lowMassTail(curve),
      rawCrest: rawCrestFor(rawHint, headlineBand),
      reason: `coupling clears the null (P${couplingPercentile.toFixed(0)}, z=${couplingZ.toFixed(2)}) — alive`,
    };
  }

  const tail = lowMassTail(curve);
  const ceiling = highMassCeiling(curve);
  const clipCrest = clipCurveCrest(curve);
  const rawCrest = rawCrestFor(rawHint, headlineBand);

  if (rawCrest !== null && rawCrest < RAW_CREST_FLAT) {
    return {
      attributedLayer: 1,
      lowMassTail: tail,
      rawCrest,
      reason: `low coupling (z=${couplingZ.toFixed(2)}); raw crest ${rawCrest.toFixed(2)} < ${RAW_CREST_FLAT} — the track was flat (Layer 1: signal)`,
    };
  }

  if (
    (rawCrest !== null && rawCrest >= RAW_CREST_FLAT && tail >= LOW_MASS_CRUSHED) ||
    ceiling >= LOW_MASS_CRUSHED ||
    (clipCrest > 0 && clipCrest < 1.15)
  ) {
    return {
      attributedLayer: 1,
      lowMassTail: tail,
      rawCrest,
      reason: `low coupling (z=${couplingZ.toFixed(2)}); normalized curve compressed (low-tail ${(tail * 100).toFixed(0)}%, ceiling ${(ceiling * 100).toFixed(0)}%, clip crest ${clipCrest.toFixed(2)}) — the normalizer flattened it (Layer 1: prime flattener)`,
    };
  }

  return {
    attributedLayer: 2,
    lowMassTail: tail,
    rawCrest,
    reason: `low coupling (z=${couplingZ.toFixed(2)}); curve is dynamic (${(tail * 100).toFixed(0)}% low-mass tail${rawCrest !== null ? `, raw crest ${rawCrest.toFixed(2)}` : ""}) but the picture ignores it (Layer 2: binding)`,
  };
}

function lowMassTail(curve: number[]): number {
  if (curve.length === 0) {
    return 0;
  }
  let max = 0;
  for (const x of curve) {
    if (x > max) {
      max = x;
    }
  }
  if (max <= 1e-9) {
    return 1;
  }
  const floor = LOW_MASS_THRESHOLD * max;
  let below = 0;
  for (const x of curve) {
    if (x < floor) {
      below += 1;
    }
  }
  return below / curve.length;
}

function rawCrestFor(
  rawHint: CosmosAudio["rawDynamicsHint"],
  headlineBand: IntentBand,
): number | null {
  if (!rawHint) {
    return null;
  }
  switch (headlineBand) {
    case "bass":
    case "bassFast":
      return rawHint.bass;
    case "mid":
    case "midFast":
      return rawHint.mid;
    case "treble":
    case "trebleFast":
      return rawHint.treble;
    default:
      return Math.max(rawHint.bass, rawHint.mid, rawHint.treble);
  }
}

export type IntentBindingCheck = {
  band: IntentBand;
  element: string;
  axis: string;
  intendedStrength: "subtle" | "strong";
  actualCoupling: number;
  couplingPercentile: number;
  discriminates: boolean;
  discriminatesConfidence: "low-confidence on short clips";
  pass: boolean;
};

export type IntentCheckResult = {
  deterministic: true;
  hard: false;
  dropMs: number;
  drop: {
    pass: boolean;
    dropStructural: number;
    dropLuminance: number;
    actualPeakMs: number;
  };
  arcPeakAlignmentMs: number;
  translationTripwire: { pass: boolean; violations: string[] };
  axisCoverage: {
    pass: boolean;
    structural: boolean;
    light: boolean;
    texture: boolean;
  };
  bindings: IntentBindingCheck[];
  deferToJudge: string[];
};

export type IntentCheckInput = {
  intent: RenderIntent;
  delta: number[];
  meanL: number[];
  audio: CosmosAudio;
  fps: number;
};

export function checkIntent(input: IntentCheckInput): IntentCheckResult {
  const { intent, delta, meanL, audio, fps } = input;

  const winStart = Math.max(0, Math.round(((intent.dropMs - 500) / 1000) * fps));
  const winEnd = Math.min(delta.length, Math.round(((intent.dropMs + 1000) / 1000) * fps));
  const deltaBaseline = median(delta) || 1e-9;
  let dropStructural = 0;
  let peakFrame = winStart;
  for (let f = winStart; f < winEnd && f < delta.length; f++) {
    const ratio = delta[f] / deltaBaseline;
    if (ratio > dropStructural) {
      dropStructural = ratio;
      peakFrame = f;
    }
  }

  const lumDeltas: number[] = [];
  for (let f = 1; f < meanL.length; f++) {
    lumDeltas.push(Math.abs(meanL[f] - meanL[f - 1]));
  }
  const lumBaseline = median(lumDeltas) || 1e-9;
  let dropLuminance = 0;
  const lumWinStart = Math.max(1, winStart);
  const lumWinEnd = Math.min(meanL.length, winEnd);
  for (let f = lumWinStart; f < lumWinEnd; f++) {
    const ratio = Math.abs(meanL[f] - meanL[f - 1]) / lumBaseline;
    if (ratio > dropLuminance) {
      dropLuminance = ratio;
    }
  }

  let globalPeakFrame = 0;
  let globalPeak = -1;
  for (let f = 0; f < delta.length; f++) {
    if (delta[f] > globalPeak) {
      globalPeak = delta[f];
      globalPeakFrame = f;
    }
  }
  const actualPeakMs = Math.round((globalPeakFrame / fps) * 1000);
  const arcPeakAlignmentMs = Math.abs(actualPeakMs - intent.dropMs);

  const dropPass = dropStructural >= 2.0 || dropLuminance >= 1.5;

  const violations: string[] = [];
  for (const bnd of intent.bindings) {
    if (bnd.axis === "translation" && !SMOOTHED_BANDS.includes(bnd.band)) {
      violations.push(`${bnd.band}→translation (${bnd.element})`);
    }
  }

  let hasStructural = false;
  let hasLight = false;
  let hasTexture = false;
  for (const bnd of intent.bindings) {
    if (STRUCTURAL_AXES.includes(bnd.axis)) {
      hasStructural = true;
    }
    if (LIGHT_AXES.includes(bnd.axis)) {
      hasLight = true;
    }
    if (TEXTURE_AXES.includes(bnd.axis)) {
      hasTexture = true;
    }
  }

  const bandList: IntentBand[] = ["energy", "sub", "bass", "mid", "treble", "air", "flux"];
  const deltaDet = detrendLinear(delta);
  const meanLDet =
    meanL.length >= delta.length ? detrendLinear(meanL.slice(0, delta.length)) : null;
  const { minLag, maxLag } = lagWindowForFps(fps);

  const bindings: IntentBindingCheck[] = intent.bindings.map((bnd, idx) => {
    const preferLight = LIGHT_AXES.includes(bnd.axis);
    const curve = sampleBandAtFrames(audio, bnd.band, delta.length, fps);
    const curveDet = detrendLinear(curve);
    const claimed = bestCouplingScore(
      deltaDet,
      meanLDet,
      curveDet,
      detrendLinear(absDerivative(curve)),
      minLag,
      maxLag,
      preferLight,
    ).r;
    const nullDist = phaseRandomizedNull(
      deltaDet,
      meanLDet,
      curveDet,
      fps,
      preferLight,
      (idx + 1) * 97,
    );
    const pct = percentileOf(claimed, nullDist);

    let maxOther = -2;
    for (const other of bandList) {
      if (other === bnd.band) {
        continue;
      }
      const otherCurve = sampleBandAtFrames(audio, other, delta.length, fps);
      const r = bestCouplingScore(
        deltaDet,
        meanLDet,
        detrendLinear(otherCurve),
        detrendLinear(absDerivative(otherCurve)),
        minLag,
        maxLag,
        preferLight,
      ).r;
      if (r > maxOther) {
        maxOther = r;
      }
    }

    const floor = bnd.intendedStrength === "strong" ? 0.3 : 0.15;
    return {
      actualCoupling: claimed,
      axis: bnd.axis,
      band: bnd.band,
      couplingPercentile: Number(pct.toFixed(1)),
      discriminates: claimed >= maxOther,
      discriminatesConfidence: "low-confidence on short clips",
      element: bnd.element,
      intendedStrength: bnd.intendedStrength,
      pass: claimed >= floor && pct >= WEAK_PERCENTILE,
    };
  });

  return {
    arcPeakAlignmentMs,
    axisCoverage: {
      light: hasLight,
      pass: hasStructural && hasLight && hasTexture,
      structural: hasStructural,
      texture: hasTexture,
    },
    bindings,
    deferToJudge: [
      "aesthetic quality (liquid/lava-lamp vs HTML-y/static — Maurice's taste)",
      "whether the structural change is the INTENDED kind (warp vs hue vs edge — band correlation can't tell)",
      "binding semantic correctness beyond band correlation",
      "narrative arc quality beyond the drop spike",
    ],
    deterministic: true,
    drop: {
      actualPeakMs: Math.round((peakFrame / fps) * 1000),
      dropLuminance,
      dropStructural,
      pass: dropPass,
    },
    dropMs: intent.dropMs,
    hard: false,
    translationTripwire: { pass: violations.length === 0, violations },
  };
}

function median(xs: number[]): number {
  if (xs.length === 0) {
    return 0;
  }
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export type BeatReactivity = {
  deterministic: true;
  hard: false;

  beatGridCoupling: number;
  structuralBeatContrast: number;
  luminanceBeatContrast: number;

  beatPercentile: number;
  verdict: "reactive" | "weak" | "dead";

  arcScore: number;
  arcActivityDelta: number;
  arcLumaDelta: number;
  dropMs: number;
  dropSource: "intent" | "energyPeak";
  nullDesc: string;
};

function minMaxNorm(xs: number[]): number[] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const x of xs) {
    if (x < lo) {
      lo = x;
    }
    if (x > hi) {
      hi = x;
    }
  }
  const span = hi - lo;
  if (span <= 1e-9) {
    return xs.map(() => 0);
  }
  return xs.map((x) => (x - lo) / span);
}

function onOffBeatMean(
  signal: number[],
  beatFrames: number[],
  halfWin: number,
): { on: number; off: number } {
  const onMask = Array.from<boolean>({ length: signal.length }).fill(false);
  for (const bf of beatFrames) {
    for (let d = -halfWin; d <= halfWin; d++) {
      const f = bf + d;
      if (f >= 0 && f < signal.length) {
        onMask[f] = true;
      }
    }
  }
  let onSum = 0;
  let onN = 0;
  let offSum = 0;
  let offN = 0;
  for (let f = 0; f < signal.length; f++) {
    if (onMask[f]) {
      onSum += signal[f];
      onN += 1;
    } else {
      offSum += signal[f];
      offN += 1;
    }
  }
  return { off: offN > 0 ? offSum / offN : 0, on: onN > 0 ? onSum / onN : 0 };
}

function contrast(hiVal: number, loVal: number): number {
  const denom = hiVal + loVal;
  return denom > 1e-9 ? (hiVal - loVal) / denom : 0;
}

export type BeatReactivityInput = {
  delta: number[];
  meanL: number[];
  audio: CosmosAudio;
  fps: number;
  intent: RenderIntent | null;
};

export function scoreBeatReactivity(input: BeatReactivityInput): BeatReactivity {
  const { delta, meanL, audio, fps, intent } = input;
  const n = delta.length;

  const lumaDelta: number[] = [];
  for (let i = 0; i < n; i++) {
    lumaDelta.push(Math.abs((meanL[i + 1] ?? meanL[i] ?? 0) - (meanL[i] ?? 0)));
  }
  const structN = minMaxNorm(delta);
  const lumaN = minMaxNorm(lumaDelta);
  const combined = structN.map((s, i) => s + (lumaN[i] ?? 0));

  const beatFrames = audio.beatGrid
    .map((ms) => Math.round((ms / 1000) * fps))
    .filter((f) => f >= 0 && f < n);
  const halfWin = Math.max(1, Math.round(fps * 0.06));

  const structPair = onOffBeatMean(structN, beatFrames, halfWin);
  const lumaPair = onOffBeatMean(lumaN, beatFrames, halfWin);
  const combPair = onOffBeatMean(combined, beatFrames, halfWin);
  const structuralBeatContrast = contrast(structPair.on, structPair.off);
  const luminanceBeatContrast = contrast(lumaPair.on, lumaPair.off);
  const beatGridCoupling = contrast(combPair.on, combPair.off);

  let beatPercentile = 0;
  if (beatFrames.length >= 2 && n > 4) {
    const rng = mulberry32(NULL_SEED ^ 0x5bd1e995);
    const nullDist: number[] = [];
    for (let k = 0; k < NULL_N; k++) {
      const shift = 1 + Math.floor(rng() * (n - 1));
      const shifted = beatFrames.map((f) => (f + shift) % n);
      nullDist.push(onOffBeatMean(combined, shifted, halfWin).on);
    }
    beatPercentile = percentileOf(combPair.on, nullDist);
  }
  let verdict: "reactive" | "weak" | "dead";
  if (beatGridCoupling > 0 && beatPercentile >= 90) {
    verdict = "reactive";
  } else if (beatGridCoupling > 0 && beatPercentile >= 70) {
    verdict = "weak";
  } else {
    verdict = "dead";
  }

  let dropMs = intent && intent.dropMs > 0 ? intent.dropMs : 0;
  let dropSource: "intent" | "energyPeak" = "intent";
  if (dropMs <= 0) {
    dropSource = "energyPeak";
    let peak = -Infinity;
    let peakMs = 0;
    for (const s of audio.energyCurve) {
      if (s.energy > peak) {
        peak = s.energy;
        peakMs = s.timeMs;
      }
    }
    dropMs = peakMs;
  }
  const dropFrame = Math.min(n - 1, Math.max(0, Math.round((dropMs / 1000) * fps)));
  const arcActivityDelta = contrast(
    mean(combined.slice(dropFrame)),
    mean(combined.slice(0, dropFrame)),
  );
  const lumaCut = Math.min(meanL.length, dropFrame + 1);
  const arcLumaDelta = contrast(mean(meanL.slice(lumaCut)), mean(meanL.slice(0, lumaCut)));
  const arcScore = Math.max(0, 0.6 * arcActivityDelta + 0.4 * arcLumaDelta);

  return {
    arcActivityDelta: Number(arcActivityDelta.toFixed(4)),
    arcLumaDelta: Number(arcLumaDelta.toFixed(4)),
    arcScore: Number(arcScore.toFixed(4)),
    beatGridCoupling: Number(beatGridCoupling.toFixed(4)),
    beatPercentile: Number(beatPercentile.toFixed(1)),
    deterministic: true,
    dropMs,
    dropSource,
    hard: false,
    luminanceBeatContrast: Number(luminanceBeatContrast.toFixed(4)),
    nullDesc: `phase-shuffle beat-grid, mulberry32, N=${NULL_N}; on-beat window ±${halfWin}f; reactive>=P90`,
    structuralBeatContrast: Number(structuralBeatContrast.toFixed(4)),
    verdict,
  };
}

export const ARC_ANCHOR_PCTS = [0.05, 0.25, 0.45, 0.65, 0.85] as const;
const ARC_PRE_CARD_PCT = 0.85;
const ARC_COLOR_WEIGHT = 0.25;
const ARC_FLOOR = 0.22;

const ARC_REGION_FLOOR = 0.36;

export const ARC_PRESENCE_STRIKING = 0.22;
const ARC_WINDOW_DIV = 3;
const ARC_WINDOW_STRIDE_DIV = 2;
const ARC_MIN_FRAMES = 10;
const ARC_ANCHOR_HALF_WIN = 3;
const ARC_RECUR_SEC = 6.0;
const ARC_SUSTAINED_SEC = 2.0;
const ARC_SUSTAINED_FRAC = 0.45;
const ARC_SIG_G = 6;
const ARC_SIG_DIM = ARC_SIG_G * ARC_SIG_G * 3;
const ARC_DEPARTURE_GRID_FLOOR = 0.03 * ARC_SIG_DIM * 255;
const ARC_DEPARTURE_REF_FRAC = 0.35;

const ARC_HUE_BINS = 8;
const ARC_SAT_BINS = 4;
const ARC_VAL_BINS = 4;

export type ArcSegmentChange = {
  grayMad: number;
  edgeMad: number;
  colorDist: number;
  combined: number;
};

export type ArcIntentCheck = {
  declared: boolean;
  dropMs: number;

  dropSegment: number;
  dropSegmentChange: number;

  meetsArc: boolean;
};

export type ArcResult = {
  deterministic: true;
  hard: true;
  dead: boolean;
  verdict: "evolving" | "dead" | "inconclusive";

  inconclusive?: string;

  wholeClipChange: number;

  minSegmentChange: number;

  bestWindowChange: number;
  floor: number;

  regionFloor: number;
  anchorPcts: number[];
  anchorFrames: number[];
  segments: ArcSegmentChange[];
  intentArc: ArcIntentCheck | null;
};

function arcLumaPlane(frame: Float32Array, width: number, height: number): Float32Array {
  const pix = width * height;
  const gray = new Float32Array(pix);
  for (let p = 0; p < pix; p++) {
    gray[p] = (0.299 * frame[p * 3] + 0.587 * frame[p * 3 + 1] + 0.114 * frame[p * 3 + 2]) / 255;
  }
  const out = new Float32Array(pix);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy >= 0 && yy < height && xx >= 0 && xx < width) {
            sum += gray[yy * width + xx];
            n += 1;
          }
        }
      }
      out[y * width + x] = sum / n;
    }
  }
  return out;
}

function sobelMap(plane: Float32Array, width: number, height: number): Float32Array {
  const out = new Float32Array(plane.length);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const gx =
        -plane[i - width - 1] -
        2 * plane[i - 1] -
        plane[i + width - 1] +
        plane[i - width + 1] +
        2 * plane[i + 1] +
        plane[i + width + 1];
      const gy =
        -plane[i - width - 1] -
        2 * plane[i - width] -
        plane[i - width + 1] +
        plane[i + width - 1] +
        2 * plane[i + width] +
        plane[i + width + 1];
      out[i] = Math.hypot(gx, gy) / 4;
    }
  }
  return out;
}

function hsvHistogram(frame: Float32Array, width: number, height: number): Float32Array {
  const pix = width * height;
  const hist = new Float32Array(ARC_HUE_BINS * ARC_SAT_BINS * ARC_VAL_BINS);
  for (let p = 0; p < pix; p++) {
    const r = frame[p * 3] / 255;
    const g = frame[p * 3 + 1] / 255;
    const b = frame[p * 3 + 2] / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const c = max - min;
    let hue = 0;
    if (c > 1e-6) {
      if (max === r) {
        hue = ((g - b) / c) % 6;
      } else if (max === g) {
        hue = (b - r) / c + 2;
      } else {
        hue = (r - g) / c + 4;
      }
      hue /= 6;
      if (hue < 0) {
        hue += 1;
      }
    }
    const sat = max > 1e-6 ? c / max : 0;
    const hi = Math.min(ARC_HUE_BINS - 1, Math.floor(hue * ARC_HUE_BINS));
    const si = Math.min(ARC_SAT_BINS - 1, Math.floor(sat * ARC_SAT_BINS));
    const vi = Math.min(ARC_VAL_BINS - 1, Math.floor(max * ARC_VAL_BINS));
    hist[(hi * ARC_SAT_BINS + si) * ARC_VAL_BINS + vi] += 1;
  }
  for (let i = 0; i < hist.length; i++) {
    hist[i] /= pix;
  }
  return hist;
}

function bhattacharyya(a: Float32Array, b: Float32Array): number {
  let bc = 0;
  for (let i = 0; i < a.length; i++) {
    bc += Math.sqrt(a[i] * b[i]);
  }
  return 1 - Math.min(1, bc);
}

function madFloat(a: Float32Array, b: Float32Array): number {
  let d = 0;
  for (let p = 0; p < a.length; p++) {
    d += Math.abs(a[p] - b[p]);
  }
  return d / a.length;
}

function madFloatWindow(
  a: Float32Array,
  b: Float32Array,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  let d = 0;
  let count = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const i = y * width + x;
      d += Math.abs(a[i] - b[i]);
      count += 1;
    }
  }
  return count > 0 ? d / count : 0;
}

function hsvHistogramWindow(
  frame: Float32Array,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): Float32Array {
  const hist = new Float32Array(ARC_HUE_BINS * ARC_SAT_BINS * ARC_VAL_BINS);
  let count = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const p = y * width + x;
      const r = frame[p * 3] / 255;
      const g = frame[p * 3 + 1] / 255;
      const b = frame[p * 3 + 2] / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const c = max - min;
      let hue = 0;
      if (c > 1e-6) {
        if (max === r) {
          hue = ((g - b) / c) % 6;
        } else if (max === g) {
          hue = (b - r) / c + 2;
        } else {
          hue = (r - g) / c + 4;
        }
        hue /= 6;
        if (hue < 0) {
          hue += 1;
        }
      }
      const sat = max > 1e-6 ? c / max : 0;
      const hi = Math.min(ARC_HUE_BINS - 1, Math.floor(hue * ARC_HUE_BINS));
      const si = Math.min(ARC_SAT_BINS - 1, Math.floor(sat * ARC_SAT_BINS));
      const vi = Math.min(ARC_VAL_BINS - 1, Math.floor(max * ARC_VAL_BINS));
      hist[(hi * ARC_SAT_BINS + si) * ARC_VAL_BINS + vi] += 1;
      count += 1;
    }
  }
  if (count > 0) {
    for (let i = 0; i < hist.length; i++) {
      hist[i] /= count;
    }
  }
  return hist;
}

function averageRgbRange(frames: Float32Array[], lo: number, hi: number): Float32Array {
  const start = Math.max(0, Math.min(frames.length - 1, lo));
  const end = Math.max(start, Math.min(frames.length - 1, hi));
  const len = frames[start].length;
  const out = new Float32Array(len);
  const count = end - start + 1;
  for (let f = start; f <= end; f++) {
    const fr = frames[f];
    for (let i = 0; i < len; i++) {
      out[i] += fr[i];
    }
  }
  const inv = 1 / count;
  for (let i = 0; i < len; i++) {
    out[i] *= inv;
  }
  return out;
}

function bestSubWindowChange(
  lumaA: Float32Array,
  lumaB: Float32Array,
  edgeA: Float32Array,
  edgeB: Float32Array,
  frameA: Float32Array,
  frameB: Float32Array,
  width: number,
  height: number,
): number {
  const w = Math.max(1, Math.min(width, Math.round(width / ARC_WINDOW_DIV)));
  const h = Math.max(1, Math.min(height, Math.round(height / ARC_WINDOW_DIV)));
  const stride = Math.max(1, Math.round(Math.min(w, h) / ARC_WINDOW_STRIDE_DIV));
  const xs = windowStarts(width, w, stride);
  const ys = windowStarts(height, h, stride);
  let best = 0;
  for (const y0 of ys) {
    for (const x0 of xs) {
      const grayMad = madFloatWindow(lumaA, lumaB, width, x0, y0, w, h);
      const edgeMad = madFloatWindow(edgeA, edgeB, width, x0, y0, w, h);
      const colorDist = bhattacharyya(
        hsvHistogramWindow(frameA, width, x0, y0, w, h),
        hsvHistogramWindow(frameB, width, x0, y0, w, h),
      );
      const combined = grayMad + edgeMad + ARC_COLOR_WEIGHT * colorDist;
      if (combined > best) {
        best = combined;
      }
    }
  }
  return best;
}

export type ArcInput = {
  rgb: RgbFrames;
  fps: number;
  intent: RenderIntent | null;

  beatPullPass?: boolean;
  flashPass?: boolean;
};

type ArcFrameFeatures = {
  avg: Float32Array;
  luma: Float32Array;
  edges: Float32Array;
  hist: Float32Array;
};

function buildArcGridPrefix(
  frames: Float32Array[],
  count: number,
  width: number,
  height: number,
): Float64Array {
  const prefix = new Float64Array((count + 1) * ARC_SIG_DIM);
  const cellCounts = new Float32Array(ARC_SIG_G * ARC_SIG_G);
  const xCell = new Int32Array(width);
  const yCell = new Int32Array(height);
  for (let x = 0; x < width; x++) {
    xCell[x] = Math.min(ARC_SIG_G - 1, Math.floor((x * ARC_SIG_G) / width));
  }
  for (let y = 0; y < height; y++) {
    yCell[y] = Math.min(ARC_SIG_G - 1, Math.floor((y * ARC_SIG_G) / height));
  }
  for (let y = 0; y < height; y++) {
    const yc = yCell[y] * ARC_SIG_G;
    for (let x = 0; x < width; x++) {
      cellCounts[yc + xCell[x]] += 1;
    }
  }
  const cur = new Float64Array(ARC_SIG_DIM);
  for (let f = 0; f < count; f++) {
    cur.fill(0);
    const fr = frames[f];
    for (let y = 0; y < height; y++) {
      const yc = yCell[y] * ARC_SIG_G;
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const p = (rowOff + x) * 3;
        const cOff = (yc + xCell[x]) * 3;
        cur[cOff] += fr[p];
        cur[cOff + 1] += fr[p + 1];
        cur[cOff + 2] += fr[p + 2];
      }
    }
    const prevBase = f * ARC_SIG_DIM;
    const nextBase = (f + 1) * ARC_SIG_DIM;
    for (let c = 0; c < ARC_SIG_G * ARC_SIG_G; c++) {
      const inv = cellCounts[c] > 0 ? 1 / cellCounts[c] : 0;
      const cOff = c * 3;
      prefix[nextBase + cOff] = prefix[prevBase + cOff] + cur[cOff] * inv;
      prefix[nextBase + cOff + 1] = prefix[prevBase + cOff + 1] + cur[cOff + 1] * inv;
      prefix[nextBase + cOff + 2] = prefix[prevBase + cOff + 2] + cur[cOff + 2] * inv;
    }
  }
  return prefix;
}

function gridForRange(prefix: Float64Array, lo: number, hi: number): Float32Array {
  const out = new Float32Array(ARC_SIG_DIM);
  const inv = 1 / Math.max(1, hi - lo + 1);
  const baseLo = lo * ARC_SIG_DIM;
  const baseHi = (hi + 1) * ARC_SIG_DIM;
  for (let i = 0; i < ARC_SIG_DIM; i++) {
    out[i] = (prefix[baseHi + i] - prefix[baseLo + i]) * inv;
  }
  return out;
}

function gridL1ToRange(prefix: Float64Array, lo: number, hi: number, target: Float32Array): number {
  const inv = 1 / Math.max(1, hi - lo + 1);
  const baseLo = lo * ARC_SIG_DIM;
  const baseHi = (hi + 1) * ARC_SIG_DIM;
  let sum = 0;
  for (let i = 0; i < ARC_SIG_DIM; i++) {
    sum += Math.abs((prefix[baseHi + i] - prefix[baseLo + i]) * inv - target[i]);
  }
  return sum;
}

function minChange(a: ArcSegmentChange, b: ArcSegmentChange): ArcSegmentChange {
  return a.combined <= b.combined ? a : b;
}

function maxChange(a: ArcSegmentChange, b: ArcSegmentChange): ArcSegmentChange {
  return a.combined >= b.combined ? a : b;
}

function pairSegmentChange(a: ArcFrameFeatures, b: ArcFrameFeatures): ArcSegmentChange {
  const grayMad = madFloat(a.luma, b.luma);
  const edgeMad = madFloat(a.edges, b.edges);
  const colorDist = bhattacharyya(a.hist, b.hist);
  return {
    colorDist,
    combined: grayMad + edgeMad + ARC_COLOR_WEIGHT * colorDist,
    edgeMad,
    grayMad,
  };
}

export function scoreArc(input: ArcInput): ArcResult {
  const { rgb, fps, intent, beatPullPass, flashPass } = input;
  const { width, height, frames } = rgb;
  const n = frames.length;

  const anchorPcts = [...ARC_ANCHOR_PCTS];
  if (n < ARC_MIN_FRAMES) {
    return {
      anchorFrames: [],
      anchorPcts,
      bestWindowChange: 0,
      dead: false,
      deterministic: true,
      floor: ARC_FLOOR,
      hard: true,
      inconclusive: "tooShort",
      intentArc: null,
      minSegmentChange: 0,
      regionFloor: ARC_REGION_FLOOR,
      segments: [],
      verdict: "inconclusive",
      wholeClipChange: 0,
    };
  }

  const preCardEnd = Math.max(0, Math.min(n - 1, Math.ceil(ARC_PRE_CARD_PCT * (n - 1)) - 1));
  const anchorFrames = anchorPcts.map((p) =>
    Math.min(preCardEnd, Math.max(0, Math.round(p * (n - 1)))),
  );
  const halfWin = n >= 20 ? ARC_ANCHOR_HALF_WIN : 0;
  const anchorBounds = anchorFrames.map((idx) => {
    const lo = Math.max(0, idx - halfWin);
    const hi = Math.min(preCardEnd, idx + halfWin);
    return { hi, idx, leftWin: idx - lo, lo, rightWin: hi - idx };
  });

  const featureCache = new Map<string, ArcFrameFeatures>();
  const getFeatures = (lo: number, hi: number): ArcFrameFeatures => {
    const key = `${lo}:${hi}`;
    const cached = featureCache.get(key);
    if (cached) {
      return cached;
    }
    const avg = averageRgbRange(frames, lo, hi);
    const lumaPlane = arcLumaPlane(avg, width, height);
    const feat: ArcFrameFeatures = {
      avg,
      edges: sobelMap(lumaPlane, width, height),
      hist: hsvHistogram(avg, width, height),
      luma: lumaPlane,
    };
    featureCache.set(key, feat);
    return feat;
  };

  const anchorFeats = anchorBounds.map((b) => getFeatures(b.lo, b.hi));
  const gridPrefix = buildArcGridPrefix(frames, preCardEnd + 1, width, height);
  const anchorGrids = anchorBounds.map((b) => gridForRange(gridPrefix, b.lo, b.hi));
  const recurSpan = Math.max(1, Math.min(Math.round(fps * ARC_RECUR_SEC), Math.floor(n * 0.35)));

  const evalRange = (
    lo: number,
    hi: number,
    targetFeat: ArcFrameFeatures,
  ): { change: ArcSegmentChange; window: number } => {
    const candFeat = getFeatures(lo, hi);
    return {
      change: pairSegmentChange(candFeat, targetFeat),
      window: bestSubWindowChange(
        candFeat.luma,
        targetFeat.luma,
        candFeat.edges,
        targetFeat.edges,
        candFeat.avg,
        targetFeat.avg,
        width,
        height,
      ),
    };
  };

  const minDistanceFromNeighborhood = (
    targetFeat: ArcFrameFeatures,
    targetGrid: Float32Array,
    targetLeftWin: number,
    targetRightWin: number,
    nLo: number,
    nHi: number,
    fallbackIdx: number,
  ): { change: ArcSegmentChange; window: number } => {
    const fbLo = Math.max(0, fallbackIdx - halfWin);
    const fbHi = Math.min(preCardEnd, fallbackIdx + halfWin);
    const fallbackRes = evalRange(fbLo, fbHi, targetFeat);

    const fLo = Math.max(nLo, targetLeftWin);
    const fHi = Math.min(nHi, preCardEnd - targetRightWin);
    if (fLo > fHi) {
      return fallbackRes;
    }

    const len = fHi - fLo + 1;
    const dByFrame = new Float64Array(len);
    const scored: Array<{ f: number; d: number }> = [];
    for (let f = fLo; f <= fHi; f++) {
      const d = gridL1ToRange(gridPrefix, f - targetLeftWin, f + targetRightWin, targetGrid);
      dByFrame[f - fLo] = d;
      scored.push({ d, f });
    }
    scored.sort((a, b) => a.d - b.d);

    const winLen = targetLeftWin + targetRightWin + 1;
    const sustainedFrames = Math.min(
      len,
      Math.max(
        1,
        Math.min(
          Math.max(winLen * 2, Math.round(fps * ARC_SUSTAINED_SEC)),
          Math.ceil(len * ARC_SUSTAINED_FRAC),
        ),
      ),
    );
    const dFallback = gridL1ToRange(gridPrefix, fbLo, fbHi, targetGrid);
    const departureDelta = Math.max(ARC_DEPARTURE_GRID_FLOOR, ARC_DEPARTURE_REF_FRAC * dFallback);

    const maxBetween = (a: number, b: number): number => {
      let mx = -1;
      for (let m = a + 1; m < b; m++) {
        const v = dByFrame[m - fLo];
        if (v > mx) {
          mx = v;
        }
      }
      return mx;
    };

    let recurringPair: [number, number] | null = null;
    let minActive = scored[0].f;
    let maxActive = scored[0].f;
    for (let k = 1; k < sustainedFrames; k++) {
      const { f, d } = scored[k];
      if (f - minActive >= winLen && maxBetween(minActive, f) >= d + departureDelta) {
        recurringPair = [minActive, f];
        break;
      }
      if (maxActive - f >= winLen && maxBetween(f, maxActive) >= d + departureDelta) {
        recurringPair = [f, maxActive];
        break;
      }
      if (f < minActive) {
        minActive = f;
      }
      if (f > maxActive) {
        maxActive = f;
      }
    }

    let bestChange = fallbackRes.change;
    let bestWin = fallbackRes.window;

    if (recurringPair) {
      const [fa, fb] = recurringPair;
      const resA = evalRange(fa - targetLeftWin, fa + targetRightWin, targetFeat);
      const resB = evalRange(fb - targetLeftWin, fb + targetRightWin, targetFeat);
      const pairChange = maxChange(resA.change, resB.change);
      const pairWin = Math.max(resA.window, resB.window);
      if (pairChange.combined < bestChange.combined) {
        bestChange = pairChange;
      }
      if (pairWin < bestWin) {
        bestWin = pairWin;
      }
    }

    const sustainedFrame = scored[sustainedFrames - 1].f;
    const sustainedRes = evalRange(
      sustainedFrame - targetLeftWin,
      sustainedFrame + targetRightWin,
      targetFeat,
    );
    if (sustainedRes.change.combined < bestChange.combined) {
      bestChange = sustainedRes.change;
    }
    if (sustainedRes.window < bestWin) {
      bestWin = sustainedRes.window;
    }

    return {
      change: bestChange,
      window: bestWin,
    };
  };

  const lastIdx = anchorFrames.length - 1;

  const sustainedAdjacent = (k: number): { change: ArcSegmentChange; window: number } => {
    const boundA = anchorBounds[k];
    const boundB = anchorBounds[k + 1];
    const hasBack = k > 0;
    const hasFwd = k + 1 < lastIdx;

    const backRes = hasBack
      ? minDistanceFromNeighborhood(
          anchorFeats[k + 1],
          anchorGrids[k + 1],
          boundB.leftWin,
          boundB.rightWin,
          Math.max(0, boundA.idx - recurSpan),
          boundA.idx,
          boundA.idx,
        )
      : null;

    const fwdRes = hasFwd
      ? minDistanceFromNeighborhood(
          anchorFeats[k],
          anchorGrids[k],
          boundA.leftWin,
          boundA.rightWin,
          boundB.idx,
          Math.min(preCardEnd, boundB.idx + recurSpan),
          boundB.idx,
        )
      : null;

    if (backRes && fwdRes) {
      return {
        change: minChange(backRes.change, fwdRes.change),
        window: Math.min(backRes.window, fwdRes.window),
      };
    }
    if (backRes) {
      return backRes;
    }
    if (fwdRes) {
      return fwdRes;
    }
    return {
      change: pairSegmentChange(anchorFeats[k], anchorFeats[k + 1]),
      window: bestSubWindowChange(
        anchorFeats[k].luma,
        anchorFeats[k + 1].luma,
        anchorFeats[k].edges,
        anchorFeats[k + 1].edges,
        anchorFeats[k].avg,
        anchorFeats[k + 1].avg,
        width,
        height,
      ),
    };
  };

  const sustainedSpan = (): { change: ArcSegmentChange; window: number } => {
    const boundA = anchorBounds[0];
    const boundB = anchorBounds[lastIdx];
    const mid = Math.floor((boundA.idx + boundB.idx) / 2);
    const novelEnd = minDistanceFromNeighborhood(
      anchorFeats[lastIdx],
      anchorGrids[lastIdx],
      boundB.leftWin,
      boundB.rightWin,
      0,
      Math.min(mid, recurSpan),
      boundA.idx,
    );
    const goneStart = minDistanceFromNeighborhood(
      anchorFeats[0],
      anchorGrids[0],
      boundA.leftWin,
      boundA.rightWin,
      Math.max(mid + 1, preCardEnd - recurSpan),
      preCardEnd,
      boundB.idx,
    );
    return {
      change: maxChange(novelEnd.change, goneStart.change),
      window: Math.max(novelEnd.window, goneStart.window),
    };
  };

  const segments: ArcSegmentChange[] = [];
  let bestWindowChange = 0;
  for (let k = 0; k < anchorFrames.length - 1; k++) {
    const pair = sustainedAdjacent(k);
    segments.push(pair.change);
    if (pair.window > bestWindowChange) {
      bestWindowChange = pair.window;
    }
  }

  const netPair = sustainedSpan();
  const netSpan = netPair.change.combined;
  if (netPair.window * 0.85 > bestWindowChange) {
    bestWindowChange = netPair.window * 0.85;
  }

  const combinedList = segments.map((s) => s.combined);
  const adjacentMean = mean(combinedList);
  const wholeClipChange = Math.max(adjacentMean, netSpan * 0.72);
  const minSegmentChange = Math.min(...combinedList);

  const evolving = wholeClipChange >= ARC_FLOOR || bestWindowChange >= ARC_REGION_FLOOR;

  const presenceQuiet =
    !evolving &&
    beatPullPass === true &&
    flashPass === true &&
    bestWindowChange >= ARC_PRESENCE_STRIKING;

  const dead = !evolving && !presenceQuiet;

  let intentArc: ArcIntentCheck | null = null;
  if (intent && intent.dropMs > 0) {
    const durationMs = (n / Math.max(1, fps)) * 1000;
    const dropPct = durationMs > 0 ? intent.dropMs / durationMs : 0;
    let dropSegment = 0;
    for (let k = 0; k < anchorPcts.length - 1; k++) {
      if (dropPct >= anchorPcts[k] && dropPct <= anchorPcts[k + 1]) {
        dropSegment = k;
        break;
      }
      if (dropPct > anchorPcts[anchorPcts.length - 1]) {
        dropSegment = segments.length - 1;
      }
    }

    const preStart = Math.max(0, Math.round(((intent.dropMs - 2000) / 1000) * fps));
    const preEnd = Math.max(preStart, Math.round(((intent.dropMs - 500) / 1000) * fps));
    const postStart = Math.min(n - 1, Math.max(0, Math.round((intent.dropMs / 1000) * fps)));
    const postEnd = Math.min(
      n - 1,
      Math.max(postStart, Math.round(((intent.dropMs + 2000) / 1000) * fps)),
    );
    const preAvg = averageRgbRange(frames, preStart, preEnd);
    const postAvg = averageRgbRange(frames, postStart, postEnd);
    const preLuma = arcLumaPlane(preAvg, width, height);
    const postLuma = arcLumaPlane(postAvg, width, height);
    const directDropChange =
      madFloat(preLuma, postLuma) +
      madFloat(sobelMap(preLuma, width, height), sobelMap(postLuma, width, height)) +
      ARC_COLOR_WEIGHT *
        bhattacharyya(hsvHistogram(preAvg, width, height), hsvHistogram(postAvg, width, height));

    const dropSegmentChange = Math.max(segments[dropSegment]?.combined ?? 0, directDropChange);
    intentArc = {
      declared: true,
      dropMs: intent.dropMs,
      dropSegment,
      dropSegmentChange,
      meetsArc: dropSegmentChange >= adjacentMean * 0.9,
    };
  }

  return {
    anchorFrames,
    anchorPcts,
    bestWindowChange,
    dead,
    deterministic: true,
    floor: ARC_FLOOR,
    hard: true,
    ...(presenceQuiet ? { inconclusive: "presenceQuiet" } : {}),
    intentArc,
    minSegmentChange,
    regionFloor: ARC_REGION_FLOOR,
    segments,
    verdict: presenceQuiet ? "inconclusive" : dead ? "dead" : "evolving",
    wholeClipChange,
  };
}

const SEAM_SAMPLES = 16;
const SEAM_MIN_FRAMES = 3;
const SEAM_SPIKE_RATIO = 3;
const SEAM_ABS_FLOOR = 6;
const SEAM_NEIGHBORHOOD = 4;
const SEAM_POS_TOL = 2;
const SEAM_BAND_MARGIN = 0.18;

export type SeamAxis = "row" | "column";

export type Seam = {
  axis: SeamAxis;

  positionPct: number;

  frames: number;

  ratio: number;
};

export type SeamResult = {
  deterministic: true;
  hard: false;
  detected: boolean;

  seam: Seam | null;
  sampledFrames: number;
};

function seamLuma(frame: Float32Array, width: number, height: number): Float32Array {
  const pix = width * height;
  const out = new Float32Array(pix);
  for (let p = 0; p < pix; p++) {
    out[p] = 0.299 * frame[p * 3] + 0.587 * frame[p * 3 + 1] + 0.114 * frame[p * 3 + 2];
  }
  return out;
}

function rowDiffs(luma: Float32Array, width: number, height: number): number[] {
  const out: number[] = [];
  for (let r = 0; r < height - 1; r++) {
    let d = 0;
    for (let x = 0; x < width; x++) {
      d += Math.abs(luma[r * width + x] - luma[(r + 1) * width + x]);
    }
    out.push(d / width);
  }
  return out;
}

function colDiffs(luma: Float32Array, width: number, height: number): number[] {
  const out: number[] = [];
  for (let c = 0; c < width - 1; c++) {
    let d = 0;
    for (let y = 0; y < height; y++) {
      d += Math.abs(luma[y * width + c] - luma[y * width + c + 1]);
    }
    out.push(d / height);
  }
  return out;
}

type SeamHit = { frame: number; index: number; ratio: number };

function bandSpikes(diffs: number[], frame: number, extent: number): SeamHit[] {
  const out: SeamHit[] = [];
  for (let i = 0; i < diffs.length; i++) {
    const pct = (i + 0.5) / extent;
    if (pct < SEAM_BAND_MARGIN || pct > 1 - SEAM_BAND_MARGIN) {
      continue;
    }
    const here = diffs[i];
    if (here < SEAM_ABS_FLOOR) {
      continue;
    }

    if (i > 0 && diffs[i - 1] > here) {
      continue;
    }
    if (i < diffs.length - 1 && diffs[i + 1] > here) {
      continue;
    }
    const neighbours: number[] = [];
    for (let d = -SEAM_NEIGHBORHOOD; d <= SEAM_NEIGHBORHOOD; d++) {
      if (d === 0) {
        continue;
      }
      const j = i + d;
      if (j >= 0 && j < diffs.length) {
        neighbours.push(diffs[j]);
      }
    }
    if (neighbours.length === 0) {
      continue;
    }

    const base = Math.max(median(neighbours), 1);
    const ratio = here / base;
    if (ratio >= SEAM_SPIKE_RATIO) {
      out.push({ frame, index: i, ratio });
    }
  }
  return out;
}

function clusterSeam(hits: SeamHit[], axis: SeamAxis, extent: number): Seam | null {
  if (hits.length < SEAM_MIN_FRAMES) {
    return null;
  }
  let best: Seam | null = null;
  for (const anchor of hits) {
    const cluster = hits.filter((h) => Math.abs(h.index - anchor.index) <= SEAM_POS_TOL);

    const perFrame = new Map<number, SeamHit>();
    for (const hit of cluster) {
      const prev = perFrame.get(hit.frame);
      if (!prev || hit.ratio > prev.ratio) {
        perFrame.set(hit.frame, hit);
      }
    }
    if (perFrame.size < SEAM_MIN_FRAMES) {
      continue;
    }
    const reps = [...perFrame.values()];
    const ratio = median(reps.map((c) => c.ratio));
    const positionPct = (median(reps.map((c) => c.index)) + 0.5) / extent;
    if (
      best === null ||
      perFrame.size > best.frames ||
      (perFrame.size === best.frames && ratio > best.ratio)
    ) {
      best = { axis, frames: perFrame.size, positionPct, ratio };
    }
  }
  return best;
}

export function scoreSeam(rgb: RgbFrames): SeamResult {
  const { width, height, frames } = rgb;
  const n = frames.length;

  const sampleCount = Math.min(SEAM_SAMPLES, n);
  const sampled = new Set<number>();
  for (let k = 0; k < sampleCount; k++) {
    const idx = sampleCount <= 1 ? 0 : Math.round((k / (sampleCount - 1)) * (n - 1));
    sampled.add(idx);
  }
  const sampledFrames = sampled.size;

  const rowHits: SeamHit[] = [];
  const colHits: SeamHit[] = [];
  for (const fi of sampled) {
    const luma = seamLuma(frames[fi], width, height);
    if (height >= 2) {
      rowHits.push(...bandSpikes(rowDiffs(luma, width, height), fi, height));
    }
    if (width >= 2) {
      colHits.push(...bandSpikes(colDiffs(luma, width, height), fi, width));
    }
  }

  const candidates = [clusterSeam(rowHits, "row", height), clusterSeam(colHits, "column", width)]
    .filter((s): s is Seam => s !== null)
    .sort((a, b) => b.frames - a.frames || b.ratio - a.ratio);
  const seam = candidates[0] ?? null;

  return {
    detected: seam !== null,
    deterministic: true,
    hard: false,
    sampledFrames,
    seam,
  };
}

export type GateRollup = {
  hardPass: boolean;
  blockingFailures: string[];
  advisories: string[];
};

export type MotionReport = {
  trackId: string;

  allowFlash: boolean;
  logId: string | null;
  video: string;
  fps: number;
  probedFps: number;
  frames: number;
  durationMs: number;
  unreliable: boolean;
  flashSafety: FlashSafetyResult;
  beatPull: BeatPullResult & { deterministic: true; hard: true };
  arc: ArcResult;
  seam: SeamResult;
  coupling: CouplingResult | null;
  beatReactivity: BeatReactivity | null;
  intent: IntentCheckResult | null;
  intentDeclaredBand: IntentBand | null;
  gate: GateRollup;
};

export type AnalyzeMotionOptions = {
  intentPath?: string;
  allowFlash?: boolean;
};

const OUT_DIR = path.resolve(import.meta.dirname, "..", "..", "out");

function resolveVideo(target: string): string {
  if (target.endsWith(".mp4")) {
    return target;
  }
  return path.join(OUT_DIR, `${target}.mp4`);
}

function deriveTrackId(target: string, video: string): string {
  if (target.endsWith(".mp4")) {
    return path.basename(video).replace(/\.mp4$/, "");
  }
  return target;
}

function rollupFlashSafety(
  flashSafety: FlashSafetyResult,
  allowFlash: boolean,
  blockingFailures: string[],
  advisories: string[],
): void {
  if (flashSafety.unsafe && !allowFlash) {
    blockingFailures.push("flashSafety");
  } else if (flashSafety.unsafe) {
    advisories.push("flashSafety.overridden(--allow-flash)");
  }
  if (flashSafety.aaaStricterFlag) {
    advisories.push("flashSafety.aaaStricterFlag");
  }
}

function rollupMotionGate(input: {
  allowFlash: boolean;
  arc: ArcResult;
  beatPull: BeatPullResult;
  beatReactivity: BeatReactivity | null;
  coupling: CouplingResult | null;
  flashSafety: FlashSafetyResult;
  intentCheck: IntentCheckResult | null;
  probedFps: number;
  seam: SeamResult;
  unreliable: boolean;
}): GateRollup {
  const blockingFailures: string[] = [];
  const advisories: string[] = [];

  rollupFlashSafety(input.flashSafety, input.allowFlash, blockingFailures, advisories);
  if (input.beatPull.beatLocked) {
    blockingFailures.push("beatPull");
  } else if (input.beatPull.inconclusive) {
    advisories.push(`beatPull.inconclusive(${input.beatPull.inconclusive})`);
  }
  if (input.arc.dead) {
    blockingFailures.push("arc.dead");
  } else if (input.arc.verdict === "inconclusive") {
    advisories.push(
      input.arc.inconclusive === "presenceQuiet"
        ? "arc.inconclusive(presenceQuiet — eyeball the reveal)"
        : `arc.inconclusive(${input.arc.inconclusive ?? "tooShort"})`,
    );
  }
  if (input.arc.intentArc && !input.arc.intentArc.meetsArc) {
    advisories.push(`arc.intentMismatch(seg${input.arc.intentArc.dropSegment})`);
  }

  if (input.seam.detected && input.seam.seam) {
    const seam = input.seam.seam;
    const position = `${seam.axis === "row" ? "y" : "x"}≈${Math.round(seam.positionPct * 100)}%`;
    advisories.push(`seam.possible(${position})`);
  }
  if (input.coupling) {
    if (input.coupling.verdict === "dead") {
      advisories.push("coupling.dead");
    } else if (input.coupling.verdict === "weak") {
      advisories.push("coupling.weak");
    }
    for (const deadZone of input.coupling.deadZones) {
      advisories.push(
        `deadZone@${deadZone.startMs}${deadZone.overlapsDrop ? "(overlapsDrop)" : ""}`,
      );
    }
    if (input.coupling.attribution.attributedLayer !== null) {
      advisories.push(`attribution.layer${input.coupling.attribution.attributedLayer}`);
    }
  }
  if (input.beatReactivity) {
    if (input.beatReactivity.verdict === "dead") {
      advisories.push("beatReactivity.dead");
    } else if (input.beatReactivity.verdict === "weak") {
      advisories.push("beatReactivity.weak");
    }
    if (input.beatReactivity.arcScore >= 0.15) {
      advisories.push(`sceneArc(${input.beatReactivity.arcScore})`);
    }
  }
  if (input.intentCheck) {
    if (!input.intentCheck.translationTripwire.pass) {
      advisories.push("intent.translationTripwire");
    }
    if (!input.intentCheck.axisCoverage.pass) {
      advisories.push("intent.axisCoverage");
    }
    if (!input.intentCheck.drop.pass) {
      advisories.push("intent.dropMissing");
    }
    if (input.intentCheck.arcPeakAlignmentMs > 1500) {
      advisories.push(`intent.arcMisaligned(${input.intentCheck.arcPeakAlignmentMs}ms)`);
    }
  }
  if (input.unreliable) {
    advisories.push(`unreliable.fps(${input.probedFps.toFixed(2)})`);
  }

  return { advisories, blockingFailures, hardPass: blockingFailures.length === 0 };
}

export function analyzeMotion(target: string, options: AnalyzeMotionOptions = {}): MotionReport {
  const video = resolveVideo(target);
  const trackId = deriveTrackId(target, video);

  const gray = extractGrayFrames(video, { height: GATE_H, probeFps: true, width: GATE_W });
  const probedFps = gray.fps;

  const unreliable = Math.abs(probedFps - 30) > 0.5;
  const reportFps = probedFps;

  const beatPullRaw = scoreBeatPull(gray.frames, {
    fps: reportFps,
    height: GATE_H,
    width: GATE_W,
  });
  const beatPull = { ...beatPullRaw, deterministic: true as const, hard: true as const };

  const delta = structuralDelta(gray.frames, { smoothFrames: 0 });

  const rgb = extractRgbFrames(video, { height: FLASH_H, probeFps: true, width: FLASH_W });
  const flashSafety = scoreFlashSafety(rgb);

  const intentFile = options.intentPath ?? path.join(OUT_DIR, `${trackId}.intent.json`);
  let intent: RenderIntent | null = null;
  if (existsSync(intentFile)) {
    try {
      const parsed = JSON.parse(readFileSync(intentFile, "utf8"));
      intent = validateRenderIntent(parsed);
      if (intent === null) {
        console.warn(
          `! intent: ${intentFile} is present but FAILED validation (schema/shape mismatch) — running WITHOUT intent checks. Re-run \`validate:intent ${intentFile}\` for per-field errors.`,
        );
      }
    } catch (err) {
      console.warn(
        `! intent: ${intentFile} is present but could not be parsed — running WITHOUT intent checks. Parse error: ${err instanceof Error ? err.message : String(err)}`,
      );
      intent = null;
    }
  }

  const propsFile = path.join(OUT_DIR, `${trackId}.props.json`);
  let audio: CosmosAudio | null = null;
  let logId: string | null = intent?.logId ?? null;
  if (existsSync(propsFile)) {
    try {
      const props = JSON.parse(readFileSync(propsFile, "utf8")) as {
        audio?: CosmosAudio;
        track?: { logId?: string };
      };
      audio = props.audio ?? null;
      logId = logId ?? props.track?.logId ?? null;
    } catch {
      audio = null;
    }
  }

  const durationMs =
    audio?.durationMs ?? Math.round((gray.frames.length / Math.max(1, reportFps)) * 1000);

  const perFrame = decodeFlashFrames(rgb);

  const arc = scoreArc({
    beatPullPass: !beatPull.beatLocked,
    flashPass: !flashSafety.unsafe,
    fps: reportFps,
    intent,
    rgb,
  });

  const seam = scoreSeam(rgb);

  let coupling: CouplingResult | null = null;
  let beatReactivity: BeatReactivity | null = null;
  if (audio) {
    coupling = scoreCoupling({
      audio,
      delta,
      fps: reportFps,
      intent,
      meanL: perFrame.meanL,
    });
    beatReactivity = scoreBeatReactivity({
      audio,
      delta,
      fps: reportFps,
      intent,
      meanL: perFrame.meanL,
    });
  }

  let intentCheck: IntentCheckResult | null = null;
  if (intent && audio) {
    intentCheck = checkIntent({ audio, delta, fps: reportFps, intent, meanL: perFrame.meanL });
  }

  const gate = rollupMotionGate({
    allowFlash: options.allowFlash === true,
    arc,
    beatPull,
    beatReactivity,
    coupling,
    flashSafety,
    intentCheck,
    probedFps,
    seam,
    unreliable,
  });

  return {
    allowFlash: options.allowFlash === true,
    arc,
    beatPull,
    beatReactivity,
    coupling,
    durationMs,
    flashSafety,
    fps: reportFps,
    frames: gray.frames.length,
    gate,
    intent: intentCheck,
    intentDeclaredBand: coupling?.intentDeclaredBand ?? null,
    logId,
    probedFps,
    seam,
    trackId,
    unreliable,
    video,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const target = args.find((a) => !a.startsWith("--"));
  const asJson = args.includes("--json");
  const allowFlash = args.includes("--allow-flash");
  const intentFlag = args.indexOf("--intent");
  const intentPath = intentFlag >= 0 ? args[intentFlag + 1] : undefined;

  if (!target) {
    console.error(
      "usage: analyze-motion <trackId|video.mp4> [--json] [--intent <file>] [--allow-flash]",
    );
    process.exit(2);
  }

  const analyzed = analyzeMotion(target, { allowFlash, intentPath });

  const report = { ...analyzed, videoSha256: sha256File(analyzed.video) };

  const reportPath = path.join(OUT_DIR, `${report.trackId}.metrics.json`);
  try {
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(
      `! could not write ${reportPath} (${error instanceof Error ? error.message : String(error)}); ship refuses without this record`,
    );
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const fl = report.flashSafety;
    console.log(
      `${fl.unsafe ? "✗" : "✓"} flash: ${fl.verdict} (general ${fl.maxGeneralFlashesPerSec}/s, red ${fl.maxRedFlashesPerSec}/s, worst area ${(fl.worstWindowArea * 100).toFixed(0)}%)`,
    );
    console.log(
      `${report.beatPull.beatLocked ? "✗" : "✓"} beat-pull: ${report.beatPull.beatLocked ? "DETECTED" : "flows"} (reversal ${report.beatPull.score.toFixed(2)})`,
    );
    const arc = report.arc;
    console.log(
      `${arc.dead ? "✗" : "✓"} arc: ${arc.verdict}${arc.inconclusive ? `(${arc.inconclusive})` : ""} (change ${arc.wholeClipChange.toFixed(3)} vs floor ${arc.floor}, best-window ${arc.bestWindowChange.toFixed(3)} vs region ${arc.regionFloor}, min-seg ${arc.minSegmentChange.toFixed(3)})${arc.intentArc ? `; drop-seg ${arc.intentArc.meetsArc ? "meets" : "MISSES"} arc` : ""}`,
    );
    if (report.seam.detected && report.seam.seam) {
      const s = report.seam.seam;
      const pos = `${s.axis === "row" ? "y" : "x"}≈${Math.round(s.positionPct * 100)}%`;
      console.log(
        `! seam: possible ${s.axis} discontinuity at ${pos} (${s.frames}/${report.seam.sampledFrames} frames, ${s.ratio.toFixed(1)}× local) — WARN only; EYEBALL it, scrub the negative-x ray for an atan branch cut (a hard horizon is legitimate)`,
      );
    }
    if (report.coupling) {
      const c = report.coupling;
      console.log(
        `~ coupling: ${c.verdict} (r=${c.coupling.toFixed(2)}, z=${c.couplingZ.toFixed(2)}, P${c.couplingPercentile.toFixed(0)}, band=${c.headlineBand}, lag=${c.lagMs}ms)${c.attribution.attributedLayer !== null ? ` [Layer ${c.attribution.attributedLayer}]` : ""}`,
      );
      if (c.deadZones.length > 0) {
        console.log(`~ ${c.deadZones.length} dead zone(s)`);
      }
    }
    if (report.intent) {
      const it = report.intent;
      console.log(
        `~ intent: drop ${it.drop.pass ? "pass" : "MISS"} (align ${it.arcPeakAlignmentMs}ms), translation ${it.translationTripwire.pass ? "ok" : "TRIPWIRE"}, coverage ${it.axisCoverage.pass ? "ok" : "GAP"}`,
      );
    }
    if (report.unreliable) {
      console.log(`! unreliable: probed fps ${report.probedFps.toFixed(2)} ≠ 30`);
    }
    if (report.gate.blockingFailures.length > 0) {
      console.error(`✗ HARD FAIL: ${report.gate.blockingFailures.join(", ")}`);
    }
  }

  process.exit(report.gate.hardPass ? 0 : 1);
}
