import { describe, expect, test } from "bun:test";
import { binHz, DspProcessor } from "./client/dsp.ts";
import {
  applyBlitGain,
  computeDriveLuminance,
  DARK_CEILING,
  encodeSrgbChannel,
  FlashLimiter,
  FlashMonitor,
  GENERAL_DELTA,
  isSaturatedRed,
  linearizeChannel,
  MAX_FLASHES_PER_SECOND,
  OpposingPairCounter,
  OUTPUT_BACKSTOP_GAIN,
  PreBlitFlashGuard,
  redSaturation,
  redValue,
  relativeLuminance,
  sameFrameRedProxy,
} from "./flash-limiter.ts";

describe("relative-luminance math (WCAG, linearized sRGB)", () => {
  test("black is 0, white is 1", () => {
    expect(relativeLuminance(0, 0, 0)).toBeCloseTo(0, 6);
    expect(relativeLuminance(1, 1, 1)).toBeCloseTo(1, 6);
  });

  test("primaries carry the canonical weights", () => {
    expect(relativeLuminance(1, 0, 0)).toBeCloseTo(0.2126, 4);
    expect(relativeLuminance(0, 1, 0)).toBeCloseTo(0.7152, 4);
    expect(relativeLuminance(0, 0, 1)).toBeCloseTo(0.0722, 4);
  });

  test("the sRGB EOTF kink at 0.04045 is exact", () => {
    expect(linearizeChannel(0.04045)).toBeCloseTo(0.04045 / 12.92, 8);
    expect(linearizeChannel(0)).toBe(0);
    expect(linearizeChannel(1)).toBe(1);

    expect(linearizeChannel(0.5)).toBeLessThan(0.5);
  });
});

describe("saturated-red gate (WCAG red-flash test)", () => {
  test("pure red is saturated, gray/white is not", () => {
    expect(isSaturatedRed(1, 0, 0)).toBe(true);
    expect(redSaturation(1, 0, 0)).toBeCloseTo(1, 6);
    expect(isSaturatedRed(1, 1, 1)).toBe(false);
    expect(isSaturatedRed(0.5, 0.5, 0.5)).toBe(false);
  });

  test("the 0.8 boundary", () => {
    expect(isSaturatedRed(0.8, 0.1, 0.1)).toBe(true);
    expect(isSaturatedRed(0.7, 0.2, 0.1)).toBe(false);
  });

  test("clamped linearized R-G-B is the WCAG red-flash signal", () => {
    expect(redValue(1, 0, 0)).toBeCloseTo(1, 6);
    expect(redValue(0, 1, 0)).toBe(0);
    expect(redValue(0.6, 0.1, 0.1)).toBeCloseTo(
      Math.max(0, linearizeChannel(0.6) - linearizeChannel(0.1) - linearizeChannel(0.1)),
      6,
    );
  });
});

function graySquare(low: number, high: number, halfPeriodMs: number, samples: number) {
  const seq: Array<{ t: number; r: number; g: number; b: number }> = [];
  for (let i = 0; i < samples; i++) {
    const v = i % 2 === 0 ? low : high;
    seq.push({ b: v, g: v, r: v, t: i * halfPeriodMs });
  }
  return seq;
}

describe("general-flash counting — the 3-pass / 4-fail law", () => {
  const LOW = 0.033;
  const HIGH = 0.318;

  test("a square wave completes one flash per full period", () => {
    const c = new OpposingPairCounter({ deltaThreshold: GENERAL_DELTA, qualifyMode: "darker" });
    let flashes = 0;

    const seq = [LOW, HIGH, LOW, HIGH, LOW, HIGH, LOW, HIGH];
    seq.forEach((v, i) => {
      const o = c.observe(i * 100, v, v < DARK_CEILING);
      if (o.flashCompleted) {
        flashes++;
      }
    });
    expect(flashes).toBe(3);
    expect(c.countInWindow(700)).toBe(3);
  });

  test("3 flashes in a trailing second PASS (no trip)", () => {
    const m = new FlashMonitor();
    let tripped = false;

    graySquare(0.2, 0.6, 100, 8).forEach((s) => {
      if (m.push(s.t, s.r, s.g, s.b).tripped) {
        tripped = true;
      }
    });
    expect(tripped).toBe(false);
    expect(m.tripCount).toBe(0);
  });

  test("a 4th flash in the same second TRIPS", () => {
    const m = new FlashMonitor();
    let tripped = false;

    graySquare(0.2, 0.6, 100, 10).forEach((s) => {
      if (m.push(s.t, s.r, s.g, s.b).tripped) {
        tripped = true;
      }
    });
    expect(tripped).toBe(true);
    expect(m.tripCount).toBeGreaterThan(0);
  });

  test("sub-threshold luminance swings never count", () => {
    const c = new OpposingPairCounter({ deltaThreshold: GENERAL_DELTA, qualifyMode: "darker" });
    let flashes = 0;

    for (let i = 0; i < 40; i++) {
      const v = i % 2 === 0 ? 0.6 : 0.62;
      if (c.observe(i * 100, relativeLuminance(v, v, v), true).flashCompleted) {
        flashes++;
      }
    }
    expect(flashes).toBe(0);
  });

  test("the darker endpoint must be below 0.80 (bright pairs are exempt)", () => {
    const c = new OpposingPairCounter({ deltaThreshold: GENERAL_DELTA, qualifyMode: "darker" });
    let flashes = 0;

    for (let i = 0; i < 20; i++) {
      const v = i % 2 === 0 ? 0.85 : 0.98;
      if (c.observe(i * 100, v, v < DARK_CEILING).flashCompleted) {
        flashes++;
      }
    }
    expect(flashes).toBe(0);
  });
});

describe("the 174 BPM = 2.9 Hz boundary case", () => {
  test("2.9 Hz opposing pairs stay under the ceiling (kick brightness passes)", () => {
    const m = new FlashMonitor();
    const halfPeriod = 1000 / 2.9 / 2;
    let tripped = false;
    let maxCount = 0;
    graySquare(0.2, 0.6, halfPeriod, 60).forEach((s) => {
      const r = m.push(s.t, s.r, s.g, s.b);
      maxCount = Math.max(maxCount, r.general);
      if (r.tripped) {
        tripped = true;
      }
    });
    expect(tripped).toBe(false);
    expect(maxCount).toBeLessThanOrEqual(MAX_FLASHES_PER_SECOND);
  });

  test("a 4 Hz strobe trips (over the ceiling)", () => {
    const m = new FlashMonitor();
    const halfPeriod = 1000 / 4 / 2;
    let tripped = false;
    graySquare(0.2, 0.6, halfPeriod, 40).forEach((s) => {
      if (m.push(s.t, s.r, s.g, s.b).tripped) {
        tripped = true;
      }
    });
    expect(tripped).toBe(true);
  });
});

describe("saturated-red limiter is independent of the general net", () => {
  const RED = { b: 0, g: 0, r: 1 };
  const GREEN = { b: 0, g: 0.545, r: 0 };

  test("equal-luminance red swings trip RED but not GENERAL", () => {
    const m = new FlashMonitor();
    let redTrip = false;
    let generalMax = 0;
    for (let i = 0; i < 40; i++) {
      const c = i % 2 === 0 ? RED : GREEN;
      const r = m.push((i * 1000) / 4 / 2, c.r, c.g, c.b);
      generalMax = Math.max(generalMax, r.general);
      if (r.tripped && r.red > MAX_FLASHES_PER_SECOND) {
        redTrip = true;
      }
    }
    expect(redTrip).toBe(true);

    expect(generalMax).toBeLessThanOrEqual(MAX_FLASHES_PER_SECOND);
  });

  test("grayscale flashes trip GENERAL but never RED (nothing is saturated)", () => {
    const m = new FlashMonitor();
    let generalTrip = false;
    let redMax = 0;
    graySquare(0.2, 0.6, 1000 / 4 / 2, 40).forEach((s) => {
      const r = m.push(s.t, s.r, s.g, s.b);
      redMax = Math.max(redMax, r.red);
      if (r.general > MAX_FLASHES_PER_SECOND) {
        generalTrip = true;
      }
    });
    expect(generalTrip).toBe(true);
    expect(redMax).toBe(0);
  });
});

describe("FlashLimiter (source-side) eases the 4th flash instead of emitting it", () => {
  test("a runaway strobe gets eased and the emitted stream stops tripping", () => {
    const limiter = new FlashLimiter();
    const monitor = new FlashMonitor();
    let easedFrames = 0;
    let emittedTrips = 0;

    for (let f = 0; f < 180; f++) {
      const t = f * (1000 / 60);
      const phase = Math.floor((t / (1000 / 6 / 2)) % 2);
      const intended = phase === 0 ? 0.05 : 0.7;
      const res = limiter.push(t, intended);
      if (res.eased) {
        easedFrames++;
      }
      const emitted = intended * res.scalar;
      const m = monitor.push(t, emitted, emitted, emitted);
      if (m.tripped) {
        emittedTrips++;
      }
    }
    expect(easedFrames).toBeGreaterThan(0);

    expect(emittedTrips).toBe(0);
    expect(limiter.trips).toBeGreaterThan(0);
  });

  test("a calm signal is passed through untouched (scalar stays 1)", () => {
    const limiter = new FlashLimiter();
    let anyEase = false;
    for (let f = 0; f < 180; f++) {
      const t = f * (1000 / 60);

      const intended = 0.3 + 0.2 * Math.sin((t / 1000) * Math.PI);
      const res = limiter.push(t, intended);
      if (res.eased || res.scalar < 0.999) {
        anyEase = true;
      }
    }
    expect(anyEase).toBe(false);
  });

  test("status reports the trailing-second counts", () => {
    const limiter = new FlashLimiter();
    for (let f = 0; f < 120; f++) {
      const t = f * (1000 / 60);
      const phase = Math.floor((t / (1000 / 5 / 2)) % 2);
      limiter.push(t, phase === 0 ? 0.05 : 0.7);
    }
    const s = limiter.status(120 * (1000 / 60));
    expect(s.generalCount).toBeGreaterThanOrEqual(0);
    expect(s.eases).toBe(limiter.trips);
  });

  test("buildup snare roll does not compound scalar to zero", () => {
    const limiter = new FlashLimiter();
    let minScalar = 1;
    for (let f = 0; f < 240; f++) {
      const t = f * (1000 / 120);
      const phase = Math.floor((t / (1000 / 6 / 2)) % 2);
      const intended = phase === 0 ? 0.42 : 0.62;
      const res = limiter.push(t, intended);
      if (res.scalar < minScalar) {
        minScalar = res.scalar;
      }
    }
    expect(minScalar).toBeGreaterThan(0.5);
  });

  test("red hold anchor tracks neutral frames between saturated red pulses at constant luminance", () => {
    const redLum = relativeLuminance(1, 0, 0);
    const neutralCh = encodeSrgbChannel(redLum);

    for (const offsetMs of [0, 168]) {
      const limiter = new FlashLimiter();
      const monitor = new FlashMonitor();
      let maxRed = 0;
      let maxGeneral = 0;
      let trips = 0;

      for (let t = 0; t <= 2500; t += 14) {
        const inRedPulse = (t + offsetMs) % 224 < 56;
        const r = inRedPulse ? 1 : neutralCh;
        const g = inRedPulse ? 0 : neutralCh;
        const b = inRedPulse ? 0 : neutralCh;
        const lum = relativeLuminance(r, g, b);
        const res = limiter.push(t, lum, {
          saturated: isSaturatedRed(r, g, b),
          value: redValue(r, g, b),
        });
        const [er, eg, eb] = applyBlitGain(r, g, b, res.scalar);
        const m = monitor.push(t, er, eg, eb);
        maxRed = Math.max(maxRed, m.red);
        maxGeneral = Math.max(maxGeneral, m.general);
        if (m.tripped) {
          trips++;
        }
      }

      expect(maxRed).toBeLessThanOrEqual(MAX_FLASHES_PER_SECOND);
      expect(maxGeneral).toBeLessThanOrEqual(MAX_FLASHES_PER_SECOND);
      expect(trips).toBe(0);
      expect(limiter.trips).toBeGreaterThan(0);
    }
  });
});

describe("PreBlitFlashGuard — same-frame guard before final blit with readback backstop", () => {
  test("applyBlitGain scales linear luminance and redValue proportionally in sRGB", () => {
    const [r, g, b] = applyBlitGain(0.9, 0.3, 0.1, 0.4);
    expect(relativeLuminance(r, g, b)).toBeCloseTo(relativeLuminance(0.9, 0.3, 0.1) * 0.4, 5);
    expect(redValue(r, g, b)).toBeCloseTo(redValue(0.9, 0.3, 0.1) * 0.4, 5);
  });

  test("same-frame pre-blit guard caps a 6 Hz trace at <= 3 flashes/s even with delayed every-third-frame readback", () => {
    const guard = new PreBlitFlashGuard();
    const audienceMonitor = new FlashMonitor();
    const delayQueue: Array<[number, number, number]> = [];
    let maxGeneral = 0;
    let trips = 0;

    for (let f = 0; f < 180; f++) {
      const t = f * (1000 / 60);
      const phase = Math.floor((t / (1000 / 6 / 2)) % 2);
      const srgbLevel = phase === 0 ? 0.05 : 0.7;
      const intendedLum = relativeLuminance(srgbLevel, srgbLevel, srgbLevel);

      if (f % 3 === 0 && delayQueue.length >= 2) {
        const delayed = delayQueue.shift() ?? [0, 0, 0];
        guard.recordReadback(t, {
          mean: delayed,
          quadrants: [delayed, delayed, delayed, delayed],
        });
      }

      const verdict = guard.evaluate(t, intendedLum);
      const displayed = applyBlitGain(srgbLevel, srgbLevel, srgbLevel, verdict.blitGain);
      delayQueue.push(displayed);

      const m = audienceMonitor.push(t, displayed[0], displayed[1], displayed[2]);
      maxGeneral = Math.max(maxGeneral, m.general);
      if (m.tripped) {
        trips++;
      }
    }

    expect(maxGeneral).toBeLessThanOrEqual(MAX_FLASHES_PER_SECOND);
    expect(trips).toBe(0);
    expect(guard.status(3000).eases).toBeGreaterThan(0);
  });

  test("readback backstop clamps blitGain immediately when an unguided shader strobes", () => {
    const guard = new PreBlitFlashGuard({ backstopGain: OUTPUT_BACKSTOP_GAIN, cooldownMs: 1500 });
    let lastTripAt = -1;

    for (let i = 0; i < 12; i++) {
      const t = i * 100;
      const level = i % 2 === 0 ? 0.1 : 0.85;
      const rgb: [number, number, number] = [level, level, level];
      const rb = guard.recordReadback(t, { mean: rgb, quadrants: [rgb, rgb, rgb, rgb] });
      if (rb.tripped) {
        lastTripAt = t;
      }
    }

    expect(lastTripAt).toBeGreaterThanOrEqual(0);
    const duringCooldown = guard.evaluate(lastTripAt + 50, 0.3);
    expect(duringCooldown.backstopActive).toBe(true);
    expect(duringCooldown.blitGain).toBeLessThanOrEqual(OUTPUT_BACKSTOP_GAIN);

    const afterCooldown = guard.evaluate(lastTripAt + 1600, 0.3);
    expect(afterCooldown.backstopActive).toBe(false);
    expect(afterCooldown.blitGain).toBeGreaterThan(OUTPUT_BACKSTOP_GAIN);
  });

  test("sameFrameRedProxy detects saturated red from active palette stops", () => {
    const redPalette = [0.03, 0.03, 0.03, 1, 0, 0, 0.9, 0.7, 0.1, 0.95, 0.9, 0.8];
    const proxy = sameFrameRedProxy(redPalette, 0.5);
    expect(proxy.saturated).toBe(true);
    expect(proxy.value).toBeCloseTo(0.5, 5);

    const neutralPalette = [0.03, 0.03, 0.03, 0.4, 0.4, 0.4, 0.6, 0.6, 0.6, 0.8, 0.8, 0.8];
    const neutralProxy = sameFrameRedProxy(neutralPalette, 0.5);
    expect(neutralProxy.saturated).toBe(false);
    expect(neutralProxy.value).toBe(0);
  });

  test("independent 8 Hz bass roll in production DSP never flashes a steady 0.85 sRGB replay shader", () => {
    for (const readbackDelayFrames of [1, 2]) {
      const dsp = new DspProcessor();
      const guard = new PreBlitFlashGuard();
      const audienceMonitor = new FlashMonitor();
      const sampleRate = 48000;
      const slowBins = new Float32Array(2048);
      const fastBins = new Float32Array(1024);
      let inFlightReadback: { readyAtFrame: number; rgb: [number, number, number] } | null = null;
      let maxGeneral = 0;
      let maxRed = 0;
      let trips = 0;

      for (let f = 0; f < 300; f++) {
        const t = f * (1000 / 60);
        const pulse = Math.floor((t / (1000 / 8 / 2)) % 2) === 1;
        slowBins.fill(-120);
        fastBins.fill(-120);
        if (pulse) {
          for (let i = 1; i < slowBins.length; i++) {
            const hz = binHz(i, sampleRate, 4096);
            if (hz >= 50 && hz <= 130) {
              slowBins[i] = -6;
            }
          }
          for (let i = 1; i < fastBins.length; i++) {
            const hz = binHz(i, sampleRate, 2048);
            if (hz >= 50 && hz <= 130) {
              fastBins[i] = -6;
            }
          }
        }

        const audio = dsp.update(slowBins, fastBins, sampleRate, t);
        if (inFlightReadback !== null && f >= inFlightReadback.readyAtFrame) {
          const delayed = inFlightReadback.rgb;
          inFlightReadback = null;
          guard.recordReadback(t, {
            mean: delayed,
            quadrants: [delayed, delayed, delayed, delayed],
          });
        }

        const driveLum = computeDriveLuminance(audio.energy, audio.kick, 1.0);
        const verdict = guard.evaluate(t, driveLum);
        const displayed = applyBlitGain(0.85, 0.85, 0.85, verdict.blitGain);
        if (f % 3 === 0 && inFlightReadback === null) {
          inFlightReadback = { readyAtFrame: f + readbackDelayFrames, rgb: displayed };
        }

        const m = audienceMonitor.push(t, displayed[0], displayed[1], displayed[2]);
        maxGeneral = Math.max(maxGeneral, m.general);
        maxRed = Math.max(maxRed, m.red);
        if (m.tripped) {
          trips++;
        }
      }

      expect(maxGeneral).toBeLessThanOrEqual(MAX_FLASHES_PER_SECOND);
      expect(maxRed).toBeLessThanOrEqual(MAX_FLASHES_PER_SECOND);
      expect(trips).toBe(0);
      expect(guard.outputTripCount).toBe(0);
      expect(guard.status(5000).eases).toBeGreaterThan(0);
    }
  });

  test("independent 8 Hz bass roll does not induce red flashes on a steady saturated-red shader", () => {
    for (const readbackDelayFrames of [1, 2]) {
      const dsp = new DspProcessor();
      const guard = new PreBlitFlashGuard();
      const audienceMonitor = new FlashMonitor();
      const sampleRate = 48000;
      const slowBins = new Float32Array(2048);
      const fastBins = new Float32Array(1024);
      let inFlightReadback: { readyAtFrame: number; rgb: [number, number, number] } | null = null;
      let maxRed = 0;
      let trips = 0;

      for (let f = 0; f < 300; f++) {
        const t = f * (1000 / 60);
        const pulse = Math.floor((t / (1000 / 8 / 2)) % 2) === 1;
        slowBins.fill(-120);
        fastBins.fill(-120);
        if (pulse) {
          for (let i = 1; i < slowBins.length; i++) {
            const hz = binHz(i, sampleRate, 4096);
            if (hz >= 50 && hz <= 130) {
              slowBins[i] = -6;
            }
          }
          for (let i = 1; i < fastBins.length; i++) {
            const hz = binHz(i, sampleRate, 2048);
            if (hz >= 50 && hz <= 130) {
              fastBins[i] = -6;
            }
          }
        }

        const audio = dsp.update(slowBins, fastBins, sampleRate, t);
        if (inFlightReadback !== null && f >= inFlightReadback.readyAtFrame) {
          const delayed = inFlightReadback.rgb;
          inFlightReadback = null;
          guard.recordReadback(t, {
            mean: delayed,
            quadrants: [delayed, delayed, delayed, delayed],
          });
        }

        const driveLum = computeDriveLuminance(audio.energy, audio.kick, 1.0);
        const verdict = guard.evaluate(t, driveLum);
        const displayed = applyBlitGain(1, 0, 0, verdict.blitGain);
        if (f % 3 === 0 && inFlightReadback === null) {
          inFlightReadback = { readyAtFrame: f + readbackDelayFrames, rgb: displayed };
        }

        const m = audienceMonitor.push(t, displayed[0], displayed[1], displayed[2]);
        maxRed = Math.max(maxRed, m.red);
        if (m.tripped) {
          trips++;
        }
      }

      expect(maxRed).toBeLessThanOrEqual(MAX_FLASHES_PER_SECOND);
      expect(trips).toBe(0);
    }
  });
});
