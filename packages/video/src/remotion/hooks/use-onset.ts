import { useCurrentFrame, useVideoConfig } from "remotion";

export const useOnset = (onsets: number[], windowMs = 140): number => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  if (onsets.length === 0 || windowMs <= 0) {
    return 0;
  }

  const frameMs = 1000 / Math.max(1, fps);
  const nowMs = frame * frameMs;
  const evalMs = nowMs + 0.5 * frameMs;
  const tauMs = Math.max(25, windowMs * 0.45);
  let flash = 0;

  for (let i = 0; i < onsets.length; i++) {
    const onsetMs = onsets[i];
    if (onsetMs > evalMs) {
      break;
    }
    const delta = Math.max(0, nowMs - onsetMs);
    if (delta <= windowMs) {
      const v = onsetMs > nowMs - 0.5 * frameMs ? 1 : Math.exp(-delta / tauMs);
      if (v > flash) {
        flash = v;
      }
    }
  }

  return flash;
};
