import { useCurrentFrame, useVideoConfig } from "remotion";
import { type EnergySample } from "../types";
import { sampleCurvePeak, smoothCurveAsymmetricAtFrame, smoothCurveAtFrame } from "./sample-curve";

export type UseCurveOptions = {
  startMs?: number;

  smoothingFrames?: number;

  attackMs?: number;

  releaseMs?: number;

  peakHold?: boolean;
};

export const evaluateCurveAtFrame = (
  curve: EnergySample[],
  frame: number,
  fps: number,
  options: UseCurveOptions,
  defaults: { attackMs: number; releaseMs: number; peakHold?: boolean },
): number => {
  const startMs = options.startMs ?? 0;
  if (options.smoothingFrames !== undefined) {
    if (options.smoothingFrames <= 1 && (options.peakHold ?? defaults.peakHold)) {
      const frameMs = 1000 / Math.max(1, fps);
      const nowMs = startMs + frame * frameMs;
      return sampleCurvePeak(curve, nowMs - frameMs, nowMs);
    }
    return smoothCurveAtFrame(curve, frame, fps, startMs, options.smoothingFrames);
  }
  return smoothCurveAsymmetricAtFrame(
    curve,
    frame,
    fps,
    startMs,
    options.attackMs ?? defaults.attackMs,
    options.releaseMs ?? defaults.releaseMs,
    options.peakHold ?? defaults.peakHold ?? false,
  );
};

export const useEnergy = (curve: EnergySample[], options: UseCurveOptions = {}): number => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return evaluateCurveAtFrame(curve, frame, fps, options, { attackMs: 24, releaseMs: 140 });
};
