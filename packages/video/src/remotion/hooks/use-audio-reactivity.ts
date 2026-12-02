import { useMemo } from "react";
import { useCurrentFrame, useVideoConfig } from "remotion";
import { type CosmosAudio, type EnergySample } from "../types";
import {
  computeHit,
  computeHitAtMs,
  DEFAULT_BEAT_DECAY,
  DEFAULT_DOWNBEAT_DECAY,
  DEFAULT_HIT_ONSET_WINDOW_MS,
} from "./audio-signals";
import { useAir } from "./use-air";
import { useBass } from "./use-bass";
import { useBeat } from "./use-beat";
import { useDownbeat } from "./use-downbeat";
import { useEnergy, type UseCurveOptions } from "./use-energy";
import { useFlux } from "./use-flux";
import { useKick } from "./use-kick";
import { useMid } from "./use-mid";
import { useOnset } from "./use-onset";
import { useSnare } from "./use-snare";
import { useSub } from "./use-sub";
import { useTreble } from "./use-treble";

export { computeHit, computeHitAtMs };

type AudioReactivityInput = Pick<
  CosmosAudio,
  | "airCurve"
  | "bassCurve"
  | "beatGrid"
  | "downbeats"
  | "dropMs"
  | "energyCurve"
  | "fluxCurve"
  | "kickCurve"
  | "midCurve"
  | "onsets"
  | "snareCurve"
  | "subCurve"
  | "trebleCurve"
>;

export type DropEnvelopeOptions = {
  peakTimeMs?: number;

  riseMs?: number;

  holdMs?: number;

  fallMs?: number;

  floor?: number;
};

export type BuildEnvelopeOptions = {
  peakTimeMs?: number;

  leadMs?: number;

  releaseMs?: number;
};

export type AudioReactivityOptions = {
  beatDecay?: number;

  downbeatDecay?: number;
  swellDecay?: number;
  onsetWindowMs?: number;
  energy?: UseCurveOptions;
  bass?: UseCurveOptions;
  mid?: UseCurveOptions;
  treble?: UseCurveOptions;
  flux?: UseCurveOptions;
  sub?: UseCurveOptions;
  kick?: UseCurveOptions;
  snare?: UseCurveOptions;
  air?: UseCurveOptions;
  fastEnergy?: UseCurveOptions;
  fastBass?: UseCurveOptions;
  fastMid?: UseCurveOptions;
  fastTreble?: UseCurveOptions;
  hitBeatWeight?: number;
  hitOnsetWeight?: number;
  swellBeatWeight?: number;
  swellBassWeight?: number;
  swellEnergyWeight?: number;
  drop?: DropEnvelopeOptions;
  build?: BuildEnvelopeOptions;
};

export type AudioReactivity = {
  energy: number;

  bass: number;

  mid: number;

  treble: number;

  energyFast: number;

  bassFast: number;

  midFast: number;

  trebleFast: number;

  flux: number;

  sub: number;

  kickHit: number;

  snareHit: number;

  air: number;

  beat: number;

  downbeat: number;

  onset: number;

  hit: number;

  swell: number;

  drop: number;

  build: number;

  dropState: number;

  disturbance: number;

  peakTimeMs?: number;

  uniforms: Record<string, number>;
};

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  if (edge0 === edge1) {
    return x >= edge1 ? 1 : 0;
  }
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

export const findPeakTimeMs = (curve: EnergySample[]): number | undefined => {
  if (curve.length === 0) {
    return undefined;
  }

  let peak = curve[0];
  for (const sample of curve) {
    if (sample.energy > peak.energy) {
      peak = sample;
    }
  }
  return peak.timeMs;
};

export const dropEnvelope = (
  nowMs: number,
  peakTimeMs: number | undefined,
  options: DropEnvelopeOptions | undefined,
): number => {
  const peak = options?.peakTimeMs ?? peakTimeMs;

  if (peak === undefined) {
    return 0;
  }

  const riseMs = options?.riseMs ?? 700;
  const holdMs = options?.holdMs ?? 250;
  const fallMs = options?.fallMs ?? 900;
  const floor = options?.floor ?? 0;

  const rise = smoothstep(peak - riseMs, peak, nowMs);
  const fall = 1 - smoothstep(peak + holdMs, peak + holdMs + fallMs, nowMs);
  return clamp01(floor + (1 - floor) * rise * fall);
};

export const buildEnvelope = (
  nowMs: number,
  peakTimeMs: number | undefined,
  flux: number,
  options?: BuildEnvelopeOptions,
): number => {
  const peak = options?.peakTimeMs ?? peakTimeMs;
  if (peak === undefined) {
    return 0;
  }
  const leadMs = options?.leadMs ?? 4000;
  const releaseMs = options?.releaseMs ?? 140;
  if (nowMs <= peak - leadMs || nowMs >= peak + releaseMs) {
    return 0;
  }
  const amplitude = 0.72 + 0.28 * clamp01(flux);
  if (nowMs <= peak) {
    const t = clamp01((nowMs - (peak - leadMs)) / Math.max(1, leadMs));
    return clamp01(t * t * amplitude);
  }
  return clamp01((1 - smoothstep(peak, peak + releaseMs, nowMs)) * amplitude);
};

export const dropStateEnvelope = (
  nowMs: number,
  peakTimeMs: number | undefined,
  bass: number,
  energy: number,
  options?: Pick<DropEnvelopeOptions, "peakTimeMs">,
): number => {
  const peak = options?.peakTimeMs ?? peakTimeMs;
  if (peak === undefined) {
    return 0;
  }
  const open = smoothstep(peak - 40, peak + 160, nowMs);
  if (open <= 0) {
    return 0;
  }
  const body = clamp01(0.6 * bass + 0.4 * energy);
  return clamp01(open * (0.72 + 0.28 * body));
};

export const computeSwell = (
  swellBeat: number,
  bass: number,
  energy: number,
  beatWeight = 0,
  bassWeight = 0.6,
  energyWeight = 0.4,
): number => clamp01(swellBeat * beatWeight + bass * bassWeight + energy * energyWeight);

export const computeDisturbance = (hit: number, swell: number, drop: number): number =>
  clamp01(hit * 0.6 + swell * 0.45 + drop * 0.25);

export const resolveDropPeakTimeMs = (
  dropMs: number | undefined,
  energyCurve: EnergySample[],
): number | undefined => {
  if (dropMs !== undefined) {
    return dropMs;
  }
  if (energyCurve.length === 0) {
    return undefined;
  }
  const lastMs = energyCurve[energyCurve.length - 1].timeMs;
  if (lastMs > 10_000) {
    const guarded = energyCurve.filter((s) => s.timeMs <= lastMs - 2_000);
    return findPeakTimeMs(guarded.length > 0 ? guarded : energyCurve);
  }
  return findPeakTimeMs(energyCurve);
};

export const useAudioReactivity = (
  audio: AudioReactivityInput,
  options: AudioReactivityOptions = {},
): AudioReactivity => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const nowMs = (frame / fps) * 1000;

  const energy = useEnergy(audio.energyCurve, options.energy);
  const bass = useBass(audio.bassCurve, options.bass);
  const mid = useMid(audio.midCurve, options.mid);
  const treble = useTreble(audio.trebleCurve, options.treble);
  const energyFast = useEnergy(audio.energyCurve, {
    peakHold: true,
    smoothingFrames: 1,
    ...options.fastEnergy,
  });
  const bassFast = useBass(audio.bassCurve, {
    peakHold: true,
    smoothingFrames: 1,
    ...options.fastBass,
  });
  const midFast = useMid(audio.midCurve, {
    peakHold: true,
    smoothingFrames: 1,
    ...options.fastMid,
  });
  const trebleFast = useTreble(audio.trebleCurve, {
    peakHold: true,
    smoothingFrames: 1,
    ...options.fastTreble,
  });
  const flux = useFlux(audio.fluxCurve ?? [], options.flux);
  const sub = useSub(audio.subCurve ?? [], options.sub);
  const kickHit = useKick(audio.kickCurve ?? [], options.kick);
  const snareHit = useSnare(audio.snareCurve ?? [], options.snare);
  const air = useAir(audio.airCurve ?? [], options.air);
  const { pulse: beat } = useBeat(audio.beatGrid, {
    decay: options.beatDecay ?? DEFAULT_BEAT_DECAY,
  });
  const { pulse: downbeat } = useDownbeat(audio.downbeats ?? [], {
    decay: options.downbeatDecay ?? DEFAULT_DOWNBEAT_DECAY,
  });

  const { pulse: swellBeatRaw } = useBeat(
    (options.swellBeatWeight ?? 0) > 0 ? audio.beatGrid : [],
    { decay: options.swellDecay ?? 0.8 },
  );
  const swellBeat = (options.swellBeatWeight ?? 0) > 0 ? swellBeatRaw : 0;
  const onset = useOnset(audio.onsets, options.onsetWindowMs ?? DEFAULT_HIT_ONSET_WINDOW_MS);

  const explicitDropMs = options.drop?.peakTimeMs ?? audio.dropMs;
  const peakTimeMs = useMemo(
    () => resolveDropPeakTimeMs(audio.dropMs, audio.energyCurve),
    [audio.dropMs, audio.energyCurve],
  );
  const drop = dropEnvelope(nowMs, peakTimeMs, options.drop);
  const build = buildEnvelope(nowMs, explicitDropMs, flux, options.build);
  const dropState = dropStateEnvelope(nowMs, explicitDropMs, bass, energy, options.drop);

  const hit = computeHit(beat, onset, options.hitBeatWeight, options.hitOnsetWeight);

  const swell = computeSwell(
    swellBeat,
    bass,
    energy,
    options.swellBeatWeight,
    options.swellBassWeight,
    options.swellEnergyWeight,
  );
  const disturbance = computeDisturbance(hit, swell, drop);

  return {
    air,
    bass,
    bassFast,
    beat,
    build,
    disturbance,
    downbeat,
    drop,
    dropState,
    energy,
    energyFast,
    flux,
    hit,
    kickHit,
    mid,
    midFast,
    onset,
    peakTimeMs,
    snareHit,
    sub,
    swell,
    treble,
    trebleFast,

    uniforms: {
      u_audioBuild: build,
      u_audioDisturbance: disturbance,
      u_audioDropState: dropState,
    },
  };
};
