import { useCurrentFrame, useVideoConfig } from "remotion";
import { computeOnsetPulse, DEFAULT_ONSET_WINDOW_MS } from "./audio-signals";

export const useOnset = (onsets: number[], windowMs = DEFAULT_ONSET_WINDOW_MS): number => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const frameMs = 1000 / Math.max(1, fps);
  const nowMs = frame * frameMs;
  return computeOnsetPulse(onsets, nowMs, windowMs, frameMs);
};
