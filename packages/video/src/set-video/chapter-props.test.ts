import { describe, expect, test } from "bun:test";

import { HOP_MS } from "../pipeline/audio-curves";
import { analyzeChapterAudio } from "./chapter-props";

const SAMPLE_RATE = 22_050;
const BPM = 174;
const BEAT_MS = 60_000 / BPM;
const SECONDS = 24;
const DROP_MS = 12_000;

function clickTrain(gainAt: (ms: number) => number): Float32Array {
  const samples = new Float32Array(SAMPLE_RATE * SECONDS);
  const beatSamples = (BEAT_MS / 1000) * SAMPLE_RATE;
  const clickLength = Math.round(0.03 * SAMPLE_RATE);

  for (let beat = 0; beat * beatSamples < samples.length; beat += 1) {
    const start = Math.round(beat * beatSamples);
    const gain = gainAt((start / SAMPLE_RATE) * 1000);

    for (let i = 0; i < clickLength && start + i < samples.length; i += 1) {
      const envelope = Math.exp(-i / (clickLength * 0.25));
      const body = Math.sin((2 * Math.PI * 60 * i) / SAMPLE_RATE);
      const attack = 0.6 * Math.sin((2 * Math.PI * 800 * i) / SAMPLE_RATE);
      samples[start + i] = gain * envelope * (body + attack) * 0.6;
    }
  }

  return samples;
}

const CURVES = [
  "airCurve",
  "bassCurve",
  "energyCurve",
  "fluxCurve",
  "kickCurve",
  "midCurve",
  "snareCurve",
  "subCurve",
  "trebleCurve",
] as const;

describe("analyzeChapterAudio", () => {
  const audio = analyzeChapterAudio(
    { sampleRate: SAMPLE_RATE, samples: clickTrain((ms) => (ms < DROP_MS ? 0.15 : 1)) },
    SECONDS * 1000,
  );

  test("every curve is hop-spaced from zero and stays inside 0..1", () => {
    for (const name of CURVES) {
      const curve = audio[name] ?? [];

      expect(curve.length, name).toBeGreaterThan((SECONDS * 1000) / HOP_MS - 5);
      expect(
        curve.every((sample, index) => sample.timeMs === index * HOP_MS),
        name,
      ).toBe(true);
      expect(
        curve.every((sample) => sample.energy >= 0 && sample.energy <= 1),
        name,
      ).toBe(true);
    }
  });

  test("locks the tempo and lays the beat grid at its spacing", () => {
    expect(Math.abs((audio.bpm ?? 0) - BPM)).toBeLessThanOrEqual(2);

    const [first = 0, second = 0] = audio.beatGrid ?? [];
    expect(Math.abs(second - first - BEAT_MS)).toBeLessThanOrEqual(HOP_MS);
    expect((audio.downbeats ?? []).every((beat) => audio.beatGrid?.includes(beat))).toBe(true);
  });

  test("the lead drop is the strongest candidate and lands on the level jump", () => {
    const candidates = audio.dropCandidates ?? [];

    expect(candidates.length).toBeGreaterThan(0);
    expect(audio.dropMs).toBe(candidates[0]?.timeMs);
    expect(audio.dropMs).toBeDefined();
    expect(candidates[0]?.score).toBe(Math.max(...candidates.map((drop) => drop.score)));
    expect(Math.abs((audio.dropMs ?? 0) - DROP_MS)).toBeLessThanOrEqual(2_000);
  });

  test("a silent slice yields finite, flat curves instead of NaN", () => {
    const silent = analyzeChapterAudio(
      { sampleRate: SAMPLE_RATE, samples: new Float32Array(SAMPLE_RATE * 4) },
      4_000,
    );

    expect(Number.isFinite(silent.bpm)).toBe(true);
    expect((silent.energyCurve ?? []).every((sample) => sample.energy === 0)).toBe(true);
    expect(Object.values(silent.rawDynamicsHint ?? {}).every(Number.isFinite)).toBe(true);
  });
});
