import { describe, expect, test } from "bun:test";

import { type EnergySample } from "../types";
import { sampleCurve, smoothCurveAsymmetricAtFrame, smoothCurveAtFrame } from "./sample-curve";
import { evaluateCurveAtFrame } from "./use-energy";

const FPS = 50;
const ENVELOPE = { attackMs: 24, releaseMs: 140 };
const TRANSIENT = { attackMs: 0, peakHold: true, releaseMs: 55 };

const spike: EnergySample[] = [
  { energy: 0, timeMs: 0 },
  { energy: 0, timeMs: 105 },
  { energy: 1, timeMs: 110 },
  { energy: 0, timeMs: 115 },
  { energy: 0, timeMs: 1000 },
];
const SPIKE_FRAME = 6;

describe("evaluateCurveAtFrame", () => {
  test("uses the hook's own envelope when the caller passes no options", () => {
    const value = evaluateCurveAtFrame(spike, SPIKE_FRAME, FPS, {}, TRANSIENT);

    expect(value).toBe(smoothCurveAsymmetricAtFrame(spike, SPIKE_FRAME, FPS, 0, 0, 55, true));
    expect(value).toBe(1);
  });

  test("a spike between two frames is lost without peak hold, and an option can turn it off", () => {
    const held = evaluateCurveAtFrame(spike, SPIKE_FRAME, FPS, {}, TRANSIENT);
    const dropped = evaluateCurveAtFrame(spike, SPIKE_FRAME, FPS, { peakHold: false }, TRANSIENT);

    expect(held).toBe(1);
    expect(dropped).toBe(0);
    expect(evaluateCurveAtFrame(spike, SPIKE_FRAME, FPS, {}, ENVELOPE)).toBe(0);
  });

  test("caller attack and release override the defaults, zero included", () => {
    const options = { attackMs: 0, releaseMs: 0 };

    for (const frame of [0, 5, 6, 7]) {
      expect(evaluateCurveAtFrame(spike, frame, FPS, options, ENVELOPE)).toBe(
        sampleCurve(spike, (frame / FPS) * 1000),
      );
    }
  });

  test("smoothingFrames replaces the envelope with the symmetric smoother", () => {
    const options = { attackMs: 0, smoothingFrames: 4 };

    expect(evaluateCurveAtFrame(spike, 8, FPS, options, TRANSIENT)).toBe(
      smoothCurveAtFrame(spike, 8, FPS, 0, 4),
    );
  });

  test("smoothingFrames of one keeps the peak only for a peak-holding hook", () => {
    const options = { smoothingFrames: 1 };

    expect(evaluateCurveAtFrame(spike, SPIKE_FRAME, FPS, options, TRANSIENT)).toBe(1);
    expect(evaluateCurveAtFrame(spike, SPIKE_FRAME, FPS, options, ENVELOPE)).toBe(0);
  });

  test("startMs shifts the window on every path", () => {
    for (const options of [{}, { smoothingFrames: 1 }]) {
      expect(evaluateCurveAtFrame(spike, 1, FPS, { ...options, startMs: 100 }, TRANSIENT)).toBe(1);
      expect(evaluateCurveAtFrame(spike, 1, FPS, options, TRANSIENT)).toBe(0);
    }
  });
});
