import { describe, expect, test } from "bun:test";

import { fftInPlace, hannWindow } from "../../bridge/fft";
import { MEL_FFT_SIZE, MEL_SAMPLE_RATE, melFrameAt, shapeNormalize } from "../../bridge/mel";
import {
  bandEnergies,
  bandEnergies7,
  BeatClock,
  binHz,
  buildMelFilters,
  computeMelFrame,
  DspProcessor,
  spectralRms,
} from "./dsp";

const SR = 48000;
const SLOW = 4096;
const FAST = 1024;

function bumpSpectrum(fftSize: number, centerHz: number, widthHz = 60, peakDb = -20): Float32Array {
  const n = fftSize / 2;
  const bins = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const hz = binHz(i, SR, fftSize);
    bins[i] = -120 + (peakDb + 120) * Math.exp(-((hz - centerHz) ** 2) / (2 * widthHz * widthHz));
  }
  return bins;
}

describe("binHz — bin width rescales with fftSize", () => {
  test("bin 0 is DC for any size", () => {
    expect(binHz(0, SR, SLOW)).toBe(0);
    expect(binHz(0, SR, FAST)).toBe(0);
  });

  test("the 1024 analyser has ~4x the bin width of the 4096 analyser", () => {
    expect(binHz(1, SR, SLOW)).toBeCloseTo(11.71875, 5);
    expect(binHz(1, SR, FAST)).toBeCloseTo(46.875, 5);
    expect(binHz(1, SR, FAST) / binHz(1, SR, SLOW)).toBeCloseTo(4, 6);
  });
});

describe("bandEnergies — correct bucketing at both resolutions", () => {
  test("a sub-bass bump lands in the bass band (4096)", () => {
    const b = bandEnergies(bumpSpectrum(SLOW, 60), SR, SLOW);
    expect(b.bass).toBeGreaterThan(b.mid);
    expect(b.bass).toBeGreaterThan(b.treble);
  });

  test("a sub-bass bump lands in the bass band (1024 — coarse bins still bucket right)", () => {
    const b = bandEnergies(bumpSpectrum(FAST, 60), SR, FAST);
    expect(b.bass).toBeGreaterThan(b.mid);
    expect(b.bass).toBeGreaterThan(b.treble);
  });

  test("a 1kHz bump lands in the mid band, an 8kHz bump in the treble band", () => {
    const mid = bandEnergies(bumpSpectrum(SLOW, 1000, 200), SR, SLOW);
    expect(mid.mid).toBeGreaterThan(mid.bass);
    expect(mid.mid).toBeGreaterThan(mid.treble);
    const treble = bandEnergies(bumpSpectrum(SLOW, 8000, 400), SR, SLOW);
    expect(treble.treble).toBeGreaterThan(treble.bass);
    expect(treble.treble).toBeGreaterThan(treble.mid);
  });

  test("bin 0 (DC) is excluded from every band", () => {
    const bins = new Float32Array(SLOW / 2).fill(-120);
    bins[0] = 0;
    const b = bandEnergies(bins, SR, SLOW);
    expect(b.bass).toBeLessThan(1e-3);
  });

  test("bandEnergies7 isolates sub, kick, snare, and air cleanly", () => {
    const sub = bandEnergies7(bumpSpectrum(SLOW, 45, 10), SR, SLOW);
    expect(sub.sub).toBeGreaterThan(sub.kick * 2);
    expect(sub.sub).toBeGreaterThan(sub.air * 10);

    const snare = bandEnergies7(bumpSpectrum(SLOW, 3000, 300), SR, SLOW);
    expect(snare.snare).toBeGreaterThan(snare.kick * 10);

    const air = bandEnergies7(bumpSpectrum(SLOW, 11000, 500), SR, SLOW);
    expect(air.air).toBeGreaterThan(air.bass * 10);
  });
});

describe("computeMelFrame — area-normalized log-mel aligned with bridge/mel", () => {
  const filters = buildMelFilters();

  test("emits exactly MEL_BINS (40) bins", () => {
    expect(filters.length).toBe(40);
    expect(computeMelFrame(bumpSpectrum(SLOW, 120), SR, SLOW, filters).length).toBe(40);
  });

  test("is deterministic (same spectrum → identical frame)", () => {
    const s = bumpSpectrum(SLOW, 120);
    expect(computeMelFrame(s, SR, SLOW, filters)).toEqual(computeMelFrame(s, SR, SLOW, filters));
  });

  test("is frequency-discriminative: a low bump peaks in low bins, high in high bins", () => {
    const argmax = (v: number[]): number => v.reduce((best, x, i) => (x > v[best] ? i : best), 0);
    expect(argmax(computeMelFrame(bumpSpectrum(SLOW, 120), SR, SLOW, filters))).toBeLessThan(
      argmax(computeMelFrame(bumpSpectrum(SLOW, 6000, 400), SR, SLOW, filters)),
    );
  });

  test("matches bridge/mel.ts log-mel shape on the same multi-tone signal", () => {
    const freqs = [180, 720, 2400];
    const sig16 = new Float32Array(MEL_FFT_SIZE);
    for (let i = 0; i < MEL_FFT_SIZE; i++) {
      const t = i / MEL_SAMPLE_RATE;
      sig16[i] = freqs.reduce((s, f) => s + 0.25 * Math.sin(2 * Math.PI * f * t), 0);
    }
    const bridgeFrame = melFrameAt(sig16, 0);

    const win48 = hannWindow(SLOW);
    const re = new Float64Array(SLOW);
    const im = new Float64Array(SLOW);
    for (let i = 0; i < SLOW; i++) {
      const t = i / SR;
      re[i] = freqs.reduce((s, f) => s + 0.25 * Math.sin(2 * Math.PI * f * t), 0) * win48[i];
    }
    fftInPlace(re, im);
    const dbBins = new Float32Array(SLOW / 2);
    for (let k = 0; k < SLOW / 2; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / SLOW;
      dbBins[k] = 20 * Math.log10(Math.max(mag, 1e-7));
    }
    const clientFrame = shapeNormalize(
      Float32Array.from(computeMelFrame(dbBins, SR, SLOW, filters)),
    );
    let cosine = 0;
    for (let i = 0; i < bridgeFrame.length; i++) {
      cosine += bridgeFrame[i] * clientFrame[i];
    }
    expect(cosine).toBeGreaterThan(0.95);
  });

  test("area normalization and 100x log gain match independent analytical expectation on a flat spectrum", () => {
    const flatMinus20Db = new Float32Array(SLOW / 2).fill(-20);
    const frame = computeMelFrame(flatMinus20Db, SR, SLOW, filters);
    const expected = Math.log1p(0.1 * 100);
    expect(frame[2]).toBeCloseTo(expected, 5);
    expect(frame[20]).toBeCloseTo(expected, 5);
    expect(frame[39]).toBeCloseTo(expected, 5);
    expect(Math.abs(frame[39] - frame[2])).toBeLessThan(1e-5);
  });

  test("reads ONLY the buffer it is given (independent of any fast-path state)", () => {
    const slowBins = bumpSpectrum(SLOW, 120);
    const before = computeMelFrame(slowBins, SR, SLOW, filters);
    const fastBins = bumpSpectrum(FAST, 6000, 400);
    void bandEnergies(fastBins, SR, FAST);
    const after = computeMelFrame(slowBins, SR, SLOW, filters);
    expect(after).toEqual(before);
  });
});

describe("DspProcessor — dt invariance and independent snare/kick/beat signals", () => {
  const quietSlow = new Float32Array(SLOW / 2).fill(-120);
  const quietFast = new Float32Array(1024).fill(-120);
  const kickSlow = bumpSpectrum(SLOW, 90, 20, -10);
  const kickFast = bumpSpectrum(2048, 90, 20, -10);
  const snareSlow = bumpSpectrum(SLOW, 2600, 350, -10);
  const snareFast = bumpSpectrum(2048, 2600, 350, -10);

  test("envelope decay is frame-rate invariant between 60fps and 120fps", () => {
    const runAtFps = (fps: number): number => {
      const proc = new DspProcessor();
      const stepMs = 1000 / fps;
      let last = proc.update(quietSlow, quietFast, SR, 0, SLOW, 2048);
      for (let t = stepMs; t <= 400; t += stepMs) {
        const hit = t <= 50;
        last = proc.update(
          hit ? kickSlow : quietSlow,
          hit ? kickFast : quietFast,
          SR,
          t,
          SLOW,
          2048,
        );
      }
      return last.bass;
    };
    const v60 = runAtFps(60);
    const v120 = runAtFps(120);
    expect(Math.abs(v60 - v120)).toBeLessThan(0.05);
  });

  test("snareHit fires on alternating backbeat snares when kick is silent", () => {
    const proc = new DspProcessor();
    proc.update(quietSlow, quietFast, SR, 0, SLOW, 2048);
    proc.update(kickSlow, kickFast, SR, 16, SLOW, 2048);
    for (let t = 32; t <= 280; t += 16) {
      proc.update(quietSlow, quietFast, SR, t, SLOW, 2048);
    }
    const snareFrame = proc.update(snareSlow, snareFast, SR, 296, SLOW, 2048);
    expect(snareFrame.snareHit).toBeGreaterThan(0.5);
    expect(snareFrame.kickHit).toBeLessThan(0.2);
  });

  test("BeatClock tracks 174 BPM downbeats and decays to 0 in silence", () => {
    const clock = new BeatClock();
    clock.setBpm(174);
    let downbeatPeaks = 0;
    let prevDownbeat = 0;
    for (let t = 0; t <= 3000; t += 16) {
      const out = clock.step(t, 0.016, 0, 0.6);
      if (out.downbeatPulse > 0.85 && prevDownbeat <= 0.85) {
        downbeatPeaks++;
      }
      prevDownbeat = out.downbeatPulse;
    }
    expect(downbeatPeaks).toBeGreaterThanOrEqual(2);
    let silent = { beatPulse: 1, downbeatPulse: 1 };
    for (let t = 3016; t <= 4500; t += 16) {
      silent = clock.step(t, 0.016, 0, 0);
    }
    expect(silent.beatPulse).toBeLessThan(0.05);
    expect(silent.downbeatPulse).toBeLessThan(0.05);
  });

  test("rms is measured before adaptive peak normalization and stays low on sustained quiet signal", () => {
    const proc = new DspProcessor();
    const quietToneSlow = bumpSpectrum(SLOW, 180, 40, -40);
    const quietToneFast = bumpSpectrum(2048, 180, 40, -40);
    const loudToneSlow = bumpSpectrum(SLOW, 180, 40, -16);
    const loudToneFast = bumpSpectrum(2048, 180, 40, -16);

    const expectedQuietRms = spectralRms(quietToneSlow);
    const expectedLoudRms = spectralRms(loudToneSlow);
    expect(expectedLoudRms).toBeGreaterThan(expectedQuietRms * 5);

    let last = proc.update(quietToneSlow, quietToneFast, SR, 0, SLOW, 2048);
    for (let t = 50; t <= 30_000; t += 50) {
      last = proc.update(quietToneSlow, quietToneFast, SR, t, SLOW, 2048);
    }
    expect(last.energy).toBeGreaterThan(0.5);
    expect(last.rms).toBeCloseTo(expectedQuietRms, 5);
    expect(last.rms).toBeLessThan(0.15);

    const loud = proc.update(loudToneSlow, loudToneFast, SR, 30_050, SLOW, 2048);
    expect(loud.rms).toBeCloseTo(expectedLoudRms, 5);
    expect(loud.rms).toBeGreaterThan(last.rms * 5);
  });
});
