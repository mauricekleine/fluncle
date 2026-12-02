import { expect, test } from "bun:test";

import { type EnergySample } from "../types";
import {
  buildEnvelope,
  computeDisturbance,
  computeHit,
  computeSwell,
  dropEnvelope,
  dropStateEnvelope,
  findPeakTimeMs,
  resolveDropPeakTimeMs,
} from "./use-audio-reactivity";

const spikyCurve: EnergySample[] = [
  { energy: 0.4, timeMs: 0 },
  { energy: 1.0, timeMs: 2000 },
  { energy: 0.3, timeMs: 4000 },
  { energy: 0.9, timeMs: 9000 },
];

test("findPeakTimeMs: empty curve yields undefined", () => {
  expect(findPeakTimeMs([])).toBeUndefined();
});

test("findPeakTimeMs: picks the loudest sample (first of ties)", () => {
  expect(findPeakTimeMs(spikyCurve)).toBe(2000);
  const ties: EnergySample[] = [
    { energy: 0.8, timeMs: 100 },
    { energy: 0.8, timeMs: 200 },
  ];
  expect(findPeakTimeMs(ties)).toBe(100);
});

test("resolveDropPeakTimeMs: the analyzer's dropMs wins over the loudest sample", () => {
  expect(resolveDropPeakTimeMs(9000, spikyCurve)).toBe(9000);
});

test("resolveDropPeakTimeMs: falls back to the loudest sample without dropMs", () => {
  expect(resolveDropPeakTimeMs(undefined, spikyCurve)).toBe(2000);
  expect(resolveDropPeakTimeMs(undefined, [])).toBeUndefined();
});

test("dropEnvelope: no peak at all reads 0", () => {
  expect(dropEnvelope(1000, undefined, undefined)).toBe(0);
});

test("dropEnvelope: 1.0 at the peak, 0 well before the rise and after the fall", () => {
  const peak = 5000;
  expect(dropEnvelope(peak, peak, undefined)).toBe(1);
  expect(dropEnvelope(peak - 2000, peak, undefined)).toBe(0);
  expect(dropEnvelope(peak + 3000, peak, undefined)).toBe(0);
});

test("dropEnvelope: holds 1.0 through the hold window and rises monotonically", () => {
  const peak = 5000;
  expect(dropEnvelope(peak + 200, peak, undefined)).toBe(1);
  const a = dropEnvelope(peak - 600, peak, undefined);
  const b = dropEnvelope(peak - 300, peak, undefined);
  expect(a).toBeGreaterThan(0);
  expect(b).toBeGreaterThan(a);
});

test("dropEnvelope: explicit options.peakTimeMs overrides the detected peak", () => {
  expect(dropEnvelope(8000, 5000, { peakTimeMs: 8000 })).toBe(1);
  expect(dropEnvelope(5000, 5000, { peakTimeMs: 8000 })).toBe(0);
});

test("dropEnvelope: floor is kept outside the drop window", () => {
  expect(dropEnvelope(0, 20_000, { floor: 0.2 })).toBeCloseTo(0.2, 6);
  expect(dropEnvelope(20_000, 20_000, { floor: 0.2 })).toBe(1);
});

test("computeHit: default weights and the 0..1 clamp", () => {
  expect(computeHit(0, 0)).toBe(0);
  expect(computeHit(0.5, 0)).toBeCloseTo(0.31, 6);
  expect(computeHit(0, 0.5)).toBeCloseTo(0.25, 6);
  expect(computeHit(1, 1)).toBe(1);
  expect(computeHit(1, 1, 0.3, 0.3)).toBeCloseTo(0.6, 6);
});

test("computeSwell: bass+energy sum to 1.0 at a real drop; the beat term defaults OFF", () => {
  expect(computeSwell(0, 1, 1)).toBe(1);
  expect(computeSwell(1, 0, 0)).toBe(0);
  expect(computeSwell(1, 0, 0, 0.2)).toBeCloseTo(0.2, 6);
  expect(computeSwell(0, 0.5, 0.5)).toBeCloseTo(0.5, 6);
});

test("computeDisturbance: hit+swell+drop weighting, clamped", () => {
  expect(computeDisturbance(0, 0, 0)).toBe(0);
  expect(computeDisturbance(1, 0, 0)).toBeCloseTo(0.6, 6);
  expect(computeDisturbance(0, 1, 0)).toBeCloseTo(0.45, 6);
  expect(computeDisturbance(0, 0, 1)).toBeCloseTo(0.25, 6);
  expect(computeDisturbance(1, 1, 1)).toBe(1);
});

test("buildEnvelope: ramps across pre-drop crescendo window and releases after impact", () => {
  expect(buildEnvelope(5000, undefined, 0.8)).toBe(0);
  expect(buildEnvelope(3000, 8000, 0.5)).toBe(0);
  const early = buildEnvelope(5500, 8000, 0.5);
  const late = buildEnvelope(7500, 8000, 0.8);
  expect(early).toBeGreaterThan(0);
  expect(late).toBeGreaterThan(early);
  expect(buildEnvelope(8200, 8000, 0.8)).toBe(0);
});

test("buildEnvelope: release starts from the same flux-scaled amplitude as impact (never brightens post-impact)", () => {
  for (const flux of [0, 0.5, 1]) {
    const expectedPeak = 0.72 + 0.28 * flux;
    const pre = buildEnvelope(7967, 8000, flux);
    const atImpact = buildEnvelope(8000, 8000, flux);
    const after1 = buildEnvelope(8033, 8000, flux);
    const after2 = buildEnvelope(8067, 8000, flux);
    const afterEnd = buildEnvelope(8140, 8000, flux);

    expect(atImpact).toBeCloseTo(expectedPeak, 6);
    expect(pre).toBeLessThan(atImpact);
    expect(after1).toBeLessThan(atImpact);
    expect(after2).toBeLessThan(after1);
    expect(afterEnd).toBe(0);
  }
});

test("dropStateEnvelope: 0 before drop, latches high post-drop modulated by bass+energy", () => {
  expect(dropStateEnvelope(9000, undefined, 0.8, 0.8)).toBe(0);
  expect(dropStateEnvelope(7000, 8000, 0.8, 0.8)).toBe(0);
  const quiet = dropStateEnvelope(12_000, 8000, 0.2, 0.2);
  const loud = dropStateEnvelope(12_000, 8000, 0.9, 0.9);
  expect(quiet).toBeGreaterThan(0.7);
  expect(loud).toBeGreaterThan(quiet);
  expect(loud).toBeLessThanOrEqual(1);
});

test("resolveDropPeakTimeMs: ignores late tail spikes in the final 2s CloseCard zone on 20s clips", () => {
  const tailSpike: EnergySample[] = [
    { energy: 0.5, timeMs: 0 },
    { energy: 0.85, timeMs: 8000 },
    { energy: 0.6, timeMs: 15_000 },
    { energy: 1.0, timeMs: 19_260 },
    { energy: 0.7, timeMs: 20_000 },
  ];
  expect(resolveDropPeakTimeMs(undefined, tailSpike)).toBe(8000);
});
