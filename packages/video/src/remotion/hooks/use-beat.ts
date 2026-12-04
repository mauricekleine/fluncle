import { useCurrentFrame, useVideoConfig } from "remotion";
import { type BeatState, computeBeatState, DEFAULT_BEAT_DECAY } from "./audio-signals";

export type { BeatState };

export type UseBeatOptions = {
  decay?: number;
  bpm?: number;
};

export const useBeat = (beatGrid: number[], options: UseBeatOptions = {}): BeatState => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const frameMs = 1000 / Math.max(1, fps);
  const nowMs = frame * frameMs;
  return computeBeatState(beatGrid, nowMs, {
    bpm: options.bpm,
    decay: options.decay ?? DEFAULT_BEAT_DECAY,
    frameMs,
  });
};
