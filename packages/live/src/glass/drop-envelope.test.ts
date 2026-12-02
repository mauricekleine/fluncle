import { describe, expect, test } from "bun:test";

import {
  ARC_CREST_FRACTION,
  ARC_SPAN_MS,
  BUILD_RELEASE_MS,
  CANONICAL_ARC_SHAPE,
  clamp01,
  DEFAULT_DROP_DETECTOR,
  DROP_STATE_POST_MS,
  DropDetector,
  DropEnvelope,
  dropPulse,
  REVEAL_SHAPE,
  smoothstep,
} from "./drop-envelope.ts";

describe("smoothstep — matches the offline hook", () => {
  test("clamps below edge0 and above edge1", () => {
    expect(smoothstep(1, 2, 0)).toBe(0);
    expect(smoothstep(1, 2, 3)).toBe(1);
  });
  test("is 0.5 at the midpoint and eased (never linear)", () => {
    expect(smoothstep(0, 1, 0.5)).toBeCloseTo(0.5, 6);
    expect(smoothstep(0, 1, 0.25)).toBeLessThan(0.25);
  });
  test("degenerate edge0 === edge1 is a hard step", () => {
    expect(smoothstep(5, 5, 4.99)).toBe(0);
    expect(smoothstep(5, 5, 5)).toBe(1);
  });
});

describe("dropPulse — a rise/hold/fall pulse around a peak", () => {
  const shape = { fallMs: 2000, holdMs: 500, riseMs: 1000 };
  const peak = 10000;

  test("is 0 before the rise begins and after the fall completes", () => {
    expect(dropPulse(peak - shape.riseMs - 1, peak, shape)).toBe(0);
    expect(dropPulse(peak + shape.holdMs + shape.fallMs + 1, peak, shape)).toBe(0);
  });
  test("reaches the crest (~1) at the peak and through the hold", () => {
    expect(dropPulse(peak, peak, shape)).toBeCloseTo(1, 6);
    expect(dropPulse(peak + shape.holdMs, peak, shape)).toBeCloseTo(1, 6);
  });
  test("rises monotonically into the peak", () => {
    let prev = -1;
    for (let t = peak - shape.riseMs; t <= peak; t += 100) {
      const v = dropPulse(t, peak, shape);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });
  test("falls monotonically after the hold", () => {
    let prev = 2;
    for (let t = peak + shape.holdMs; t <= peak + shape.holdMs + shape.fallMs; t += 100) {
      const v = dropPulse(t, peak, shape);
      expect(v).toBeLessThanOrEqual(prev);
      prev = v;
    }
  });
});

describe("DropEnvelope — the scripted arrival arc (prong 1)", () => {
  test("an un-triggered engine is exactly its living idle (abstract-era scenes unchanged)", () => {
    const e = new DropEnvelope();
    for (const idle of [0, 0.2, 0.5, 1]) {
      expect(e.value(1000, idle)).toBeCloseTo(clamp01(idle), 6);
    }
    expect(e.arcActive).toBe(false);
  });

  test("buried -> crest -> settle: low early, ~1 at the crest, back to idle after", () => {
    const e = new DropEnvelope();
    const t0 = 5000;
    e.triggerArc(t0);
    const crestMs = t0 + ARC_SPAN_MS * ARC_CREST_FRACTION;

    expect(e.value(t0 + 200, 0)).toBeLessThan(0.15);

    expect(e.value(crestMs, 0)).toBeGreaterThan(0.95);

    const endMs = crestMs + CANONICAL_ARC_SHAPE.holdMs + CANONICAL_ARC_SHAPE.fallMs;
    expect(e.value(endMs + 100, 0)).toBeCloseTo(0, 6);
    expect(e.arcActive).toBe(false);
  });

  test("a scene's archived shape overrides the canonical surge/settle", () => {
    const e = new DropEnvelope();
    const t0 = 0;
    const shape = { fallMs: 1700, holdMs: 3600, riseMs: 1100 };
    e.triggerArc(t0, 240000, shape);
    const crestMs = t0 + ARC_SPAN_MS * ARC_CREST_FRACTION;
    expect(e.value(crestMs, 0)).toBeGreaterThan(0.95);

    const archivedEnd = crestMs + shape.holdMs + shape.fallMs;
    expect(e.value(archivedEnd + 100, 0)).toBeCloseTo(0, 6);
  });

  test("re-trigger restarts the arc so the peak shows again (replay `v`)", () => {
    const e = new DropEnvelope();
    e.triggerArc(0);
    const firstCrest = ARC_SPAN_MS * ARC_CREST_FRACTION;

    const firstEnd = firstCrest + CANONICAL_ARC_SHAPE.holdMs + CANONICAL_ARC_SHAPE.fallMs;
    expect(e.value(firstEnd + 100, 0)).toBeCloseTo(0, 6);

    const t1 = firstEnd + 1000;
    e.triggerArc(t1);
    const secondCrest = t1 + ARC_SPAN_MS * ARC_CREST_FRACTION;
    expect(e.value(secondCrest, 0)).toBeGreaterThan(0.95);
  });

  test("the living idle still shows through under a buried arc (max fold)", () => {
    const e = new DropEnvelope();
    e.triggerArc(0);

    expect(e.value(200, 0.4)).toBeCloseTo(0.4, 6);
  });

  test("clearArc drops the arc back to the living idle", () => {
    const e = new DropEnvelope();
    e.triggerArc(0);
    e.clearArc();
    expect(e.arcActive).toBe(false);
    expect(e.value(ARC_SPAN_MS * ARC_CREST_FRACTION, 0.1)).toBeCloseTo(0.1, 6);
  });
});

describe("DropEnvelope — the live reveal punch (prong 2)", () => {
  test("fast attack, hold, ~8s release back to the idle — never a snap", () => {
    const e = new DropEnvelope();
    const t0 = 1000;
    e.fireReveal(t0);
    expect(e.revealActive).toBe(true);

    expect(e.value(t0, 0)).toBeLessThan(0.1);
    expect(e.value(t0 + REVEAL_SHAPE.riseMs, 0)).toBeGreaterThan(0.95);

    const mid = t0 + REVEAL_SHAPE.riseMs + REVEAL_SHAPE.holdMs + REVEAL_SHAPE.fallMs / 2;
    const v = e.value(mid, 0);
    expect(v).toBeGreaterThan(0.1);
    expect(v).toBeLessThan(0.95);

    const end = t0 + REVEAL_SHAPE.riseMs + REVEAL_SHAPE.holdMs + REVEAL_SHAPE.fallMs;
    expect(e.value(end + 100, 0)).toBeCloseTo(0, 6);
    expect(e.revealActive).toBe(false);
  });

  test("arc and reveal coexist: whichever is louder wins (max)", () => {
    const e = new DropEnvelope();
    e.triggerArc(0);

    e.fireReveal(500);
    expect(e.value(500 + REVEAL_SHAPE.riseMs, 0)).toBeGreaterThan(0.95);
  });
});

describe("DropEnvelope — build and dropState phase lifecycle", () => {
  test("before any arc or reveal, build and dropState stay 0 even with active audio", () => {
    const e = new DropEnvelope();
    expect(e.build(2000, 0.6)).toBe(0);
    expect(e.dropState(2000, 0.6, 0.6)).toBe(0);
  });

  test("reveal opens dropState at peak and stays latched after the reveal pulse expires", () => {
    const e = new DropEnvelope();
    const t0 = 1000;
    expect(e.dropState(t0 - 100, 0.6, 0.6)).toBe(0);

    e.fireReveal(t0);
    expect(e.dropState(t0, 0.6, 0.6)).toBe(0);

    const peakMs = t0 + REVEAL_SHAPE.riseMs;
    const expectedLatched = 0.72 + 0.28 * 0.6;
    expect(e.dropState(peakMs, 0.6, 0.6)).toBeCloseTo(expectedLatched, 6);
    expect(e.build(peakMs, 0)).toBeCloseTo(0.72, 6);
    expect(e.build(peakMs + 33, 0)).toBeLessThan(0.72);
    expect(e.build(peakMs + BUILD_RELEASE_MS, 0)).toBe(0);

    const afterExpiry = peakMs + REVEAL_SHAPE.holdMs + REVEAL_SHAPE.fallMs + 5000;
    expect(e.value(afterExpiry, 0)).toBe(0);
    expect(e.revealActive).toBe(false);
    expect(e.dropState(afterExpiry, 0.6, 0.6)).toBeCloseTo(expectedLatched, 6);

    e.fireReveal(afterExpiry + 100);
    expect(e.dropState(afterExpiry + 100, 0.6, 0.6)).toBeCloseTo(expectedLatched, 6);

    e.reset();
    expect(e.dropState(afterExpiry + 200, 0.6, 0.6)).toBe(0);
    expect(e.build(afterExpiry + 200, 0.6)).toBe(0);
  });

  test("replay arc ramps build into crest, releases smoothly, and latches dropState past arc expiry", () => {
    const e = new DropEnvelope();
    const t0 = 2000;
    e.triggerArc(t0);
    const crestMs = t0 + ARC_SPAN_MS * ARC_CREST_FRACTION;
    const endMs = crestMs + CANONICAL_ARC_SHAPE.holdMs + CANONICAL_ARC_SHAPE.fallMs;

    expect(e.build(t0 + 1000, 0.5)).toBe(0);
    expect(e.dropState(t0 + 1000, 0.6, 0.6)).toBe(0);

    const earlyBuild = e.build(crestMs - 2000, 0);
    const lateBuild = e.build(crestMs - 500, 0);
    const impactBuild = e.build(crestMs, 0);
    const postBuild = e.build(crestMs + 33, 0);
    expect(earlyBuild).toBeGreaterThan(0);
    expect(lateBuild).toBeGreaterThan(earlyBuild);
    expect(impactBuild).toBeCloseTo(0.72, 6);
    expect(postBuild).toBeLessThan(impactBuild);
    expect(e.build(crestMs + BUILD_RELEASE_MS, 0)).toBe(0);

    expect(e.dropState(crestMs + DROP_STATE_POST_MS, 0.6, 0.6)).toBeCloseTo(0.72 + 0.28 * 0.6, 6);
    expect(e.value(endMs + 5000, 0)).toBe(0);
    expect(e.arcActive).toBe(false);
    expect(e.dropState(endMs + 5000, 0.6, 0.6)).toBeCloseTo(0.72 + 0.28 * 0.6, 6);

    e.triggerArc(endMs + 6000);
    expect(e.dropState(endMs + 6500, 0.6, 0.6)).toBe(0);
  });

  test("an early reveal during a replay arc latches immediately and suppresses a redundant arc build", () => {
    const e = new DropEnvelope();
    e.triggerArc(0);
    const crestMs = ARC_SPAN_MS * ARC_CREST_FRACTION;
    e.fireReveal(1000);
    expect(e.dropState(1000 + REVEAL_SHAPE.riseMs, 0.5, 0.5)).toBeCloseTo(0.72 + 0.28 * 0.5, 6);
    expect(e.build(crestMs - 500, 0.8)).toBe(0);
  });

  test("arming the scripted arc after texture load preserves a reveal fired after arrival reset", () => {
    const e = new DropEnvelope();
    const arriveMs = 1000;
    const revealAt = 1200;
    const peakAt = revealAt + REVEAL_SHAPE.riseMs;

    e.reset();
    e.fireReveal(revealAt);
    expect(e.value(peakAt, 0)).toBeCloseTo(1, 6);
    expect(e.dropState(peakAt, 0.6, 0.6)).toBeCloseTo(0.888, 6);

    e.triggerArc(arriveMs);
    expect(e.revealActive).toBe(true);
    expect(e.value(peakAt, 0)).toBeCloseTo(1, 6);
    expect(e.dropState(peakAt, 0.6, 0.6)).toBeCloseTo(0.888, 6);
    expect(e.build(arriveMs + ARC_SPAN_MS * ARC_CREST_FRACTION - 500, 0.8)).toBe(0);

    const eLateStart = new DropEnvelope();
    eLateStart.reset();
    eLateStart.fireReveal(revealAt);
    eLateStart.triggerArc(peakAt + 100);
    expect(eLateStart.value(peakAt + 100, 0)).toBeCloseTo(1, 6);
    expect(eLateStart.dropState(peakAt + 100, 0.6, 0.6)).toBeCloseTo(0.888, 6);

    e.triggerArc(peakAt + 20000);
    expect(e.revealActive).toBe(false);
    expect(e.dropState(peakAt + 20500, 0.6, 0.6)).toBe(0);
  });
});

function runTrace(det: DropDetector, energyAt: (ms: number) => number, totalMs: number): number[] {
  const fires: number[] = [];
  for (let t = 0; t <= totalMs; t += 16) {
    if (det.observe(t, energyAt(t))) {
      fires.push(t);
    }
  }
  return fires;
}

describe("DropDetector — the DnB drop signature (dip -> slam)", () => {
  test("fires once on a clean breakdown -> slam", () => {
    const det = new DropDetector();

    const fires = runTrace(det, (ms) => (ms < 2000 ? 0.6 : ms < 5000 ? 0.08 : 0.85), 12000);
    expect(fires.length).toBe(1);

    expect(fires[0]).toBeGreaterThanOrEqual(5000 + DEFAULT_DROP_DETECTOR.confirmMs);
    expect(fires[0]).toBeLessThan(5000 + DEFAULT_DROP_DETECTOR.confirmMs + 100);
  });

  test("never fires on a steady loud section (never armed — no dip)", () => {
    const det = new DropDetector();
    expect(runTrace(det, () => 0.65, 15000)).toEqual([]);
    expect(det.isArmed).toBe(false);
  });

  test("never fires on a dip that never slams (energy returns only to the mid band)", () => {
    const det = new DropDetector();

    const fires = runTrace(det, (ms) => (ms < 3000 ? 0.1 : 0.45), 12000);
    expect(fires).toEqual([]);
    expect(det.isArmed).toBe(true);
  });

  test("hysteresis: jitter inside the dip..surge band neither arms nor fires", () => {
    const det = new DropDetector();

    const fires = runTrace(det, (ms) => 0.42 + 0.08 * Math.sin(ms / 100), 15000);
    expect(fires).toEqual([]);
    expect(det.isArmed).toBe(false);
  });

  test("a brief slam under the confirm dwell does not fire", () => {
    const det = new DropDetector();
    const shortMs = Math.floor(DEFAULT_DROP_DETECTOR.confirmMs * 0.5);

    const fires = runTrace(
      det,
      (ms) => (ms < 3000 ? 0.1 : ms >= 5000 && ms < 5000 + shortMs ? 0.8 : 0.2),
      9000,
    );
    expect(fires).toEqual([]);
  });

  test("refractory: two drops inside the window fire once; a later one fires again", () => {
    const det = new DropDetector();

    const energyAt = (ms: number): number => {
      if (ms < 2000) {
        return 0.08;
      }
      if (ms < 4000) {
        return 0.85;
      }
      if (ms < 5000) {
        return 0.08;
      }
      if (ms < 7000) {
        return 0.85;
      }
      if (ms < 16000) {
        return 0.08;
      }
      return 0.85;
    };
    const fires = runTrace(det, energyAt, 21000);
    expect(fires.length).toBe(2);

    expect(fires[1] - fires[0]).toBeGreaterThanOrEqual(DEFAULT_DROP_DETECTOR.refractoryMs);
  });

  test("reset clears armed + refractory state", () => {
    const det = new DropDetector();
    runTrace(det, (ms) => (ms < 3000 ? 0.1 : 0.85), 6000);
    det.reset();
    expect(det.isArmed).toBe(false);
  });

  test("high-pass riser does not false-trigger; bass re-entry fires on the real drop", () => {
    const det = new DropDetector();
    const fires: number[] = [];
    for (let t = 0; t <= 9000; t += 16) {
      const energy = t < 2500 ? 0.48 : t < 5000 ? 0.72 : 0.86;
      const bass = t < 5000 ? 0.12 : 0.82;
      const flux = t >= 5000 && t < 5200 ? 0.5 : 0.1;
      if (det.observe(t, energy, { bass, flux })) {
        fires.push(t);
      }
    }
    expect(fires.length).toBe(1);
    expect(fires[0]).toBeGreaterThanOrEqual(5000 + DEFAULT_DROP_DETECTOR.confirmMs);
    expect(fires[0]).toBeLessThan(5000 + DEFAULT_DROP_DETECTOR.confirmMs + 60);
  });

  test("armed state expires after armedExpiryMs without a drop", () => {
    const det = new DropDetector();
    for (let t = 0; t <= 2000; t += 16) {
      det.observe(t, 0.1, { bass: 0.08, flux: 0 });
    }
    expect(det.isArmed).toBe(true);
    for (let t = 2016; t <= 25000; t += 16) {
      det.observe(t, 0.42, { bass: 0.35, flux: 0.05 });
    }
    expect(det.isArmed).toBe(false);
  });

  test("muted state (blackout or silenceHold) suppresses arming and firing", () => {
    const det = new DropDetector();
    const fires: number[] = [];
    for (let t = 0; t <= 7000; t += 16) {
      if (
        det.observe(t, t < 3000 ? 0.05 : 0.9, {
          bass: t < 3000 ? 0.05 : 0.9,
          flux: 0.5,
          muted: true,
        })
      ) {
        fires.push(t);
      }
    }
    expect(fires).toEqual([]);
    expect(det.isArmed).toBe(false);
  });
});
