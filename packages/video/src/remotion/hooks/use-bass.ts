import { useCurrentFrame, useVideoConfig } from "remotion";
import { type EnergySample } from "../types";
import { evaluateCurveAtFrame, type UseCurveOptions } from "./use-energy";

export const useBass = (curve: EnergySample[], options: UseCurveOptions = {}): number => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return evaluateCurveAtFrame(curve, frame, fps, options, { attackMs: 20, releaseMs: 115 });
};
