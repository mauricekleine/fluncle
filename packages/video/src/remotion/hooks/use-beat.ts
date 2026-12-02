import { useCurrentFrame, useVideoConfig } from "remotion";

export type BeatState = {
  beatIndex: number;

  beatProgress: number;

  pulse: number;
};

export type UseBeatOptions = {
  decay?: number;
  bpm?: number;
};

export const useBeat = (beatGrid: number[], options: UseBeatOptions = {}): BeatState => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const decay = options.decay ?? 3.2;

  const frameMs = 1000 / Math.max(1, fps);
  const nowMs = frame * frameMs;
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
  const isHitFrame = beatMs > nowMs - 0.5 * frameMs && beatMs <= evalMs;
  const beatProgress = isHitFrame ? 0 : Math.min(1, Math.max(0, (nowMs - beatMs) / interval));
  const pulse = isHitFrame ? 1 : Math.exp(-decay * beatProgress);

  return { beatIndex, beatProgress, pulse };
};
