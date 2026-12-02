export type BeatState = {
  beatIndex: number;

  beatProgress: number;

  pulse: number;
};

export type ComputeBeatOptions = {
  decay?: number;
  bpm?: number;
  frameMs?: number;
};

export const DEFAULT_BEAT_DECAY = 3.2;
export const DEFAULT_DOWNBEAT_DECAY = 2.2;
export const DEFAULT_ONSET_WINDOW_MS = 140;
export const DEFAULT_HIT_ONSET_WINDOW_MS = 140;

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

export const computeBeatState = (
  beatGrid: readonly number[],
  nowMs: number,
  decayOrOptions: number | ComputeBeatOptions = DEFAULT_BEAT_DECAY,
): BeatState => {
  const options =
    typeof decayOrOptions === "number" ? { decay: decayOrOptions } : decayOrOptions;
  const decay = options.decay ?? DEFAULT_BEAT_DECAY;
  const frameMs = Math.max(0, options.frameMs ?? 0);
  const evalMs = nowMs + 0.5 * frameMs;

  if (beatGrid.length === 0) {
    return { beatIndex: -1, beatProgress: 0, pulse: 0 };
  }

  let beatIndex = -1;
  for (let i = 0; i < beatGrid.length; i++) {
    if (beatGrid[i] <= evalMs) {
      beatIndex = i;
    } else {
      break;
    }
  }

  if (beatIndex < 0) {
    return { beatIndex: -1, beatProgress: 0, pulse: 0 };
  }

  const beatMs = beatGrid[beatIndex];
  const fallbackInterval = options.bpm && options.bpm > 0 ? 60_000 / options.bpm : 500;
  const nextMs =
    beatIndex + 1 < beatGrid.length
      ? beatGrid[beatIndex + 1]
      : beatMs + (beatIndex > 0 ? beatGrid[beatIndex] - beatGrid[beatIndex - 1] : fallbackInterval);

  const interval = Math.max(1, nextMs - beatMs);
  const isHitFrame = frameMs > 0 && beatMs > nowMs - 0.5 * frameMs && beatMs <= evalMs;
  const beatProgress = isHitFrame ? 0 : Math.min(1, Math.max(0, (nowMs - beatMs) / interval));
  const pulse = isHitFrame ? 1 : Math.exp(-decay * beatProgress);

  return { beatIndex, beatProgress, pulse };
};

export const computeOnsetPulse = (
  onsets: readonly number[],
  nowMs: number,
  windowMs = DEFAULT_ONSET_WINDOW_MS,
  frameMs = 0,
): number => {
  if (onsets.length === 0 || windowMs <= 0) {
    return 0;
  }

  const safeFrameMs = Math.max(0, frameMs);
  const evalMs = nowMs + 0.5 * safeFrameMs;
  const tauMs = Math.max(25, windowMs * 0.45);
  let flash = 0;

  for (let i = 0; i < onsets.length; i++) {
    const onsetMs = onsets[i];
    if (onsetMs > evalMs) {
      break;
    }
    const delta = Math.max(0, nowMs - onsetMs);
    if (delta <= windowMs) {
      const v =
        safeFrameMs > 0 && onsetMs > nowMs - 0.5 * safeFrameMs ? 1 : Math.exp(-delta / tauMs);
      if (v > flash) {
        flash = v;
      }
    }
  }

  return flash;
};

export const computeHit = (
  beat: number,
  onset: number,
  beatWeight = 0.62,
  onsetWeight = 0.5,
): number => clamp01(beat * beatWeight + onset * onsetWeight);

export const computeHitAtMs = (
  beatGrid: readonly number[],
  onsets: readonly number[],
  nowMs: number,
  options: {
    beatDecay?: number;
    bpm?: number;
    frameMs?: number;
    hitBeatWeight?: number;
    hitOnsetWeight?: number;
    onsetWindowMs?: number;
  } = {},
): number => {
  const { pulse: beat } = computeBeatState(beatGrid, nowMs, {
    bpm: options.bpm,
    decay: options.beatDecay ?? DEFAULT_BEAT_DECAY,
    frameMs: options.frameMs,
  });
  const onset = computeOnsetPulse(
    onsets,
    nowMs,
    options.onsetWindowMs ?? DEFAULT_HIT_ONSET_WINDOW_MS,
    options.frameMs,
  );
  return computeHit(beat, onset, options.hitBeatWeight, options.hitOnsetWeight);
};
