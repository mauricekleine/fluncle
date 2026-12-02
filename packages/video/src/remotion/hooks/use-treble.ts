import { useCurrentFrame, useVideoConfig } from "remotion";
import { type EnergySample } from "../types";
import { evaluateCurveAtFrame, type UseCurveOptions } from "./use-energy";

export const useTreble = (curve: EnergySample[], options: UseCurveOptions = {}): number => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return evaluateCurveAtFrame(curve, frame, fps, options, {
    attackMs: 16,
    peakHold: true,
    releaseMs: 80,
  });
};
