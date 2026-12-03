import { describe, expect, test } from "bun:test";

import { MEL_BINS, type PlanEntry, type ShowCommand } from "../contract";
import {
  applyOperatorSnapshot,
  createLocalDisplayControls,
  markBridgeDisconnected,
  setLocalBlackout,
} from "../glass/client/bridge";
import { type Fingerprint } from "./matcher";
import { shapeNormalize } from "./mel";
import { parseCommand } from "./serve";
import { createShowState } from "./state";

function frame(seed: number): Float32Array {
  const v = new Float32Array(MEL_BINS);
  const center = (seed * 7) % MEL_BINS;
  for (let i = 0; i < MEL_BINS; i++) {
    const d = Math.min(Math.abs(i - center), MEL_BINS - Math.abs(i - center));
    v[i] = Math.exp(-(d * d) / 8);
  }
  return shapeNormalize(v);
}

function track(seed: number, count: number): Float32Array[] {
  return Array.from({ length: count }, () => frame(seed));
}

function wireFrame(seed: number): number[] {
  const center = (seed * 7) % MEL_BINS;
  return Array.from({ length: MEL_BINS }, (_, i) => {
    const d = Math.min(Math.abs(i - center), MEL_BINS - Math.abs(i - center));
    return Math.exp(-(d * d) / 8) + 0.5;
  });
}

function plan(n: number): PlanEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    artists: [`Artist ${i}`],
    logId: `T${i}`,
    title: `Track ${i}`,
  }));
}

function fps(seeds: (number | null)[]): Fingerprint[] {
  return seeds.map((s, i) => ({ frames: s === null ? null : track(s, 300), logId: `T${i}` }));
}

const cfg = { firstDwellMs: 1_000, minDwellMs: 1_000, sustainMs: 1_500, windowFrames: 60 };

function ingestRaw(state: ReturnType<typeof createShowState>, raw: unknown, tMs: number): void {
  state.ingest(raw as ShowCommand, tMs);
}

describe("boot snapshot", () => {
  test("starts at pointer 0, source boot, dials at rest", () => {
    const state = createShowState(plan(3), fps([1, 2, 3]), cfg);
    const s = state.snapshot(0);
    expect(s.plan).toEqual({ pointer: 0, source: "boot", total: 3 });
    expect(s.current).toEqual({ artists: ["Artist 0"], logId: "T0", title: "Track 0" });
    expect(s.intensity).toBe(1);
    expect(s.blackout).toBe(false);
    expect(s.prearmed).toBe(false);
    expect(s.channels.matcher).toBe("ready");
  });

  test("matcher channel is off when no fingerprint has frames", () => {
    const state = createShowState(plan(2), fps([null, null]), cfg);
    expect(state.snapshot(0).channels.matcher).toBe("off");
    expect(state.matcherReady).toBe(false);
  });

  test("seq is monotonic across snapshots", () => {
    const state = createShowState(plan(1), fps([1]), cfg);
    expect(state.snapshot(0).seq).toBe(0);
    expect(state.snapshot(0).seq).toBe(1);
    expect(state.snapshot(0).seq).toBe(2);
  });
});

describe("audio channel health (stale/silent thresholds)", () => {
  test("silent before any mel frame arrives", () => {
    const state = createShowState(plan(1), fps([1]), cfg);
    expect(state.snapshot(10_000).channels.audio).toBe("silent");
  });

  test("live within 1500ms, stale past it, silent past 5000ms", () => {
    const state = createShowState(plan(2), fps([1, 2]), cfg);
    state.ingest({ cmd: "mel", frame: wireFrame(1), t: 0 }, 0);
    expect(state.snapshot(1_000).channels.audio).toBe("live");
    expect(state.snapshot(1_500).channels.audio).toBe("live");
    expect(state.snapshot(2_000).channels.audio).toBe("stale");
    expect(state.snapshot(5_000).channels.audio).toBe("stale");
    expect(state.snapshot(6_000).channels.audio).toBe("silent");
  });
});

describe("operator dials", () => {
  test("blackout on then off", () => {
    const state = createShowState(plan(1), fps([1]), cfg);
    state.ingest({ cmd: "blackout", on: true }, 0);
    expect(state.snapshot(0).blackout).toBe(true);
    state.ingest({ cmd: "blackout", on: false }, 0);
    expect(state.snapshot(0).blackout).toBe(false);
  });

  test("intensity is stored in range and clamped outside it", () => {
    const state = createShowState(plan(1), fps([1]), cfg);
    state.ingest({ cmd: "intensity", value: 1.2 }, 0);
    expect(state.snapshot(0).intensity).toBe(1.2);
    state.ingest({ cmd: "intensity", value: 999 }, 0);
    expect(state.snapshot(0).intensity).toBe(1.6);
    state.ingest({ cmd: "intensity", value: -5 }, 0);
    expect(state.snapshot(0).intensity).toBe(0.4);
  });
});

describe("plan pointer under manual commands", () => {
  test("advance / goto / rewind win instantly and set the manual source", () => {
    const state = createShowState(plan(4), fps([1, 2, 3, 4]), cfg);
    state.ingest({ cmd: "advance" }, 0);
    expect(state.snapshot(0).plan).toEqual({ pointer: 1, source: "manual", total: 4 });
    state.ingest({ cmd: "goto", index: 3 }, 100);
    expect(state.snapshot(0).plan.pointer).toBe(3);
    state.ingest({ cmd: "rewind" }, 200);
    expect(state.snapshot(0).plan.pointer).toBe(2);
  });

  test("goto is clamped to the plan bounds", () => {
    const state = createShowState(plan(4), fps([1, 2, 3, 4]), cfg);
    state.ingest({ cmd: "goto", index: 99 }, 0);
    expect(state.snapshot(0).plan.pointer).toBe(3);
    state.ingest({ cmd: "goto", index: -5 }, 0);
    expect(state.snapshot(0).plan.pointer).toBe(0);
  });

  test("current + pending reflect the pointer", () => {
    const state = createShowState(plan(4), fps([1, 2, 3, 4]), cfg);
    state.ingest({ cmd: "goto", index: 1 }, 0);
    const s = state.snapshot(0);
    expect(s.current?.logId).toBe("T1");
    expect(s.pending?.logId).toBe("T2");
  });
});

describe("heartbeat watchdog feed", () => {
  test("records the frame counter and reports its age", () => {
    const state = createShowState(plan(1), fps([1]), cfg);
    expect(state.heartbeatAgeMs(1_000)).toBe(-1);
    state.ingest({ cmd: "heartbeat", renderFrame: 42 }, 1_000);
    expect(state.heartbeatAgeMs(1_500)).toBe(500);
    expect(state.lastHeartbeatFrame()).toBe(42);
  });
});

describe("fingerprint-driven advance", () => {
  test("advances the pointer when the pending track's audio plays", () => {
    const state = createShowState(plan(3), fps([1, 2, 3]), cfg);
    for (let i = 0, t = 0; i < 120; i++, t += 100) {
      state.ingest({ cmd: "mel", frame: wireFrame(2), t }, t);
    }
    const s = state.snapshot(12_000);
    expect(s.plan.pointer).toBe(1);
    expect(s.plan.source).toBe("fingerprint");
    expect(s.match).toBeDefined();
    expect(Number.isFinite(s.match?.confidence)).toBe(true);
    expect(typeof s.match?.logId).toBe("string");
  });
});

describe("WS never-crash rail at the state boundary", () => {
  test("a mel command with no frame is dropped (no throw, audio stays silent, no match)", () => {
    const state = createShowState(plan(2), fps([1, 2]), cfg);
    expect(() => ingestRaw(state, { cmd: "mel", t: 0 }, 0)).not.toThrow();
    const s = state.snapshot(100);
    expect(s.channels.audio).toBe("silent");
    expect(s.match).toBeUndefined();
  });

  test("a null frame is dropped without throwing", () => {
    const state = createShowState(plan(2), fps([1, 2]), cfg);
    expect(() => ingestRaw(state, { cmd: "mel", frame: null, t: 0 }, 0)).not.toThrow();
    expect(state.snapshot(100).channels.audio).toBe("silent");
  });

  test("a frame SHORTER than MEL_BINS is dropped — no NaN escapes into the match", () => {
    const state = createShowState(plan(2), fps([1, 2]), cfg);

    for (let i = 0, t = 0; i < 120; i++, t += 100) {
      ingestRaw(state, { cmd: "mel", frame: [1, 2, 3], t }, t);
    }
    const s = state.snapshot(12_100);
    expect(s.channels.audio).toBe("silent");
    expect(s.match).toBeUndefined();
    expect(s.plan.pointer).toBe(0);
  });

  test("a full-length frame carrying a non-finite bin is dropped", () => {
    const state = createShowState(plan(2), fps([1, 2]), cfg);
    const bad = wireFrame(2);
    bad[10] = Number.NaN;
    for (let i = 0, t = 0; i < 120; i++, t += 100) {
      ingestRaw(state, { cmd: "mel", frame: bad, t }, t);
    }
    const s = state.snapshot(12_100);
    expect(s.channels.audio).toBe("silent");
    expect(s.match).toBeUndefined();
  });

  test("a non-finite intensity is rejected — the last good value holds, never NaN", () => {
    const state = createShowState(plan(1), fps([1]), cfg);
    state.ingest({ cmd: "intensity", value: 1.1 }, 0);
    ingestRaw(state, { cmd: "intensity", value: Number.NaN }, 0);
    ingestRaw(state, { cmd: "intensity", value: Number.POSITIVE_INFINITY }, 0);
    const s = state.snapshot(0);
    expect(s.intensity).toBe(1.1);
    expect(Number.isFinite(s.intensity)).toBe(true);
  });

  test("a non-finite goto index is rejected — the pointer never becomes NaN", () => {
    const state = createShowState(plan(4), fps([1, 2, 3, 4]), cfg);
    state.ingest({ cmd: "goto", index: 2 }, 0);
    ingestRaw(state, { cmd: "goto", index: Number.NaN }, 100);
    const s = state.snapshot(0);
    expect(s.plan.pointer).toBe(2);
    expect(Number.isFinite(s.plan.pointer)).toBe(true);
  });

  test("a non-finite heartbeat frame is ignored (watchdog age stays trustworthy)", () => {
    const state = createShowState(plan(1), fps([1]), cfg);
    ingestRaw(state, { cmd: "heartbeat", renderFrame: Number.NaN }, 1_000);
    expect(state.heartbeatAgeMs(1_500)).toBe(-1);
  });

  test("parsed mel rms drives EnergyPrearm across the command boundary even on constant mel shape", () => {
    const state = createShowState(plan(2), fps([1, 2]), cfg);
    const flatMel = Array.from({ length: MEL_BINS }, () => 1.0);
    let sawPrearmed = false;
    for (let i = 0; i < 120; i++) {
      const t = i * 100;
      const rms = i < 40 ? 0.7 : i < 75 ? 0.1 : 0.75;
      const parsed = parseCommand({ cmd: "mel", frame: flatMel, rms, t });
      expect(parsed).not.toBeNull();
      if (parsed) {
        state.ingest(parsed, t);
      }
      if (state.snapshot(t).prearmed) {
        sawPrearmed = true;
      }
    }
    expect(sawPrearmed).toBe(true);
  });
});

describe("applyOperatorSnapshot — glass display authorization gate", () => {
  test("ignores unauthorized snapshots and stale revisions so local blackout cannot be released", () => {
    const baseState = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: false });
    const unauthorizedSnap = baseState.snapshot(0);
    const localEngaged = createLocalDisplayControls({
      blackout: true,
      intensity: 0.8,
      localBlackoutLatch: true,
    });

    const denied = applyOperatorSnapshot(localEngaged, unauthorizedSnap);
    expect(denied.changed).toBe(false);
    expect(denied.next.blackout).toBe(true);
    expect(denied.next.intensity).toBe(0.8);

    const authState = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    const staleSnap = authState.snapshot(0);
    const staleRes = applyOperatorSnapshot(localEngaged, staleSnap);
    expect(staleRes.changed).toBe(false);
    expect(staleRes.next.blackout).toBe(true);

    authState.ingest({ cmd: "blackout", on: false }, 100);
    authState.ingest({ cmd: "intensity", value: 1.2 }, 100);
    const authorizedSnap = authState.snapshot(100);
    const accepted = applyOperatorSnapshot(localEngaged, authorizedSnap);
    expect(accepted.changed).toBe(true);
    expect(accepted.next.blackout).toBe(false);
    expect(accepted.next.intensity).toBe(1.2);
    expect(accepted.next.lastBlackoutRev).toBe(1);
    expect(accepted.next.lastIntensityRev).toBe(1);
    expect(accepted.next.lastOperatorRev).toBe(2);
  });

  test("fresh intensity update does not release a locally latched blackout", () => {
    const authState = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    const localLatched = setLocalBlackout(createLocalDisplayControls({ intensity: 0.9 }), true);

    authState.ingest({ cmd: "intensity", value: 1.3 }, 100);
    const snap = authState.snapshot(100);
    expect(snap.blackout).toBe(false);
    expect(snap.operatorControl).toEqual({
      authorized: true,
      blackoutRev: 0,
      instanceId: expect.any(String),
      intensityRev: 1,
      rev: 1,
    });

    const applied = applyOperatorSnapshot(localLatched, snap);
    expect(applied.changed).toBe(true);
    expect(applied.next.blackout).toBe(true);
    expect(applied.next.localBlackoutLatch).toBe(true);
    expect(applied.next.intensity).toBe(1.3);
    expect(applied.next.lastBlackoutRev).toBe(0);
    expect(applied.next.lastIntensityRev).toBe(1);
  });

  test("disconnect, local blackout latch, intensity change, and reconnect preserve blackout until explicit fresh release", () => {
    const bridgeState = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    bridgeState.ingest({ cmd: "blackout", on: true }, 10);
    bridgeState.ingest({ cmd: "blackout", on: false }, 20);
    bridgeState.ingest({ cmd: "intensity", value: 1.1 }, 30);

    let controls = createLocalDisplayControls();
    controls = applyOperatorSnapshot(controls, bridgeState.snapshot(30)).next;
    expect(controls.blackout).toBe(false);
    expect(controls.intensity).toBe(1.1);
    expect(controls.lastBlackoutRev).toBe(2);
    expect(controls.lastIntensityRev).toBe(1);

    controls = markBridgeDisconnected(controls);
    controls = setLocalBlackout(controls, true);
    expect(controls.blackout).toBe(true);
    expect(controls.localBlackoutLatch).toBe(true);

    bridgeState.ingest({ cmd: "intensity", value: 1.35 }, 100);
    const reconnectSnap = bridgeState.snapshot(100);
    const afterReconnect = applyOperatorSnapshot(controls, reconnectSnap);
    controls = afterReconnect.next;
    expect(controls.blackout).toBe(true);
    expect(controls.localBlackoutLatch).toBe(true);
    expect(controls.intensity).toBe(1.35);
    expect(controls.lastBlackoutRev).toBe(2);
    expect(controls.lastIntensityRev).toBe(2);

    bridgeState.ingest({ cmd: "intensity", value: 0.7 }, 150);
    controls = applyOperatorSnapshot(controls, bridgeState.snapshot(150)).next;
    expect(controls.blackout).toBe(true);
    expect(controls.localBlackoutLatch).toBe(true);
    expect(controls.intensity).toBe(0.7);

    bridgeState.ingest({ cmd: "blackout", on: false }, 200);
    const released = applyOperatorSnapshot(controls, bridgeState.snapshot(200));
    expect(released.changed).toBe(true);
    expect(released.next.blackout).toBe(false);
    expect(released.next.localBlackoutLatch).toBe(false);
    expect(released.next.lastBlackoutRev).toBe(3);
  });

  test("reconnecting to a restarted bridge preserves local blackout latch and accepts a subsequent fresh release", () => {
    const oldBridge = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    oldBridge.ingest({ cmd: "blackout", on: true }, 10);
    oldBridge.ingest({ cmd: "blackout", on: false }, 20);

    let controls = applyOperatorSnapshot(createLocalDisplayControls(), oldBridge.snapshot(20)).next;
    controls = markBridgeDisconnected(controls);
    controls = setLocalBlackout(controls, true);

    const restartedBridge = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    restartedBridge.ingest({ cmd: "intensity", value: 1.25 }, 100);
    controls = applyOperatorSnapshot(controls, restartedBridge.snapshot(100)).next;
    expect(controls.blackout).toBe(true);
    expect(controls.localBlackoutLatch).toBe(true);
    expect(controls.intensity).toBe(1.25);
    expect(controls.lastBlackoutRev).toBe(0);

    restartedBridge.ingest({ cmd: "blackout", on: false }, 200);
    const released = applyOperatorSnapshot(controls, restartedBridge.snapshot(200));
    expect(released.changed).toBe(true);
    expect(released.next.blackout).toBe(false);
    expect(released.next.localBlackoutLatch).toBe(false);
    expect(released.next.lastBlackoutRev).toBe(1);
  });

  test("first reconnect snapshot from a restarted bridge honors a pre-reconnect blackout release at revision 1", () => {
    const oldBridge = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    oldBridge.ingest({ cmd: "blackout", on: true }, 10);

    let controls = applyOperatorSnapshot(createLocalDisplayControls(), oldBridge.snapshot(10)).next;
    expect(controls.blackout).toBe(true);
    expect(controls.localBlackoutLatch).toBe(false);
    expect(controls.lastBlackoutRev).toBe(1);

    controls = markBridgeDisconnected(controls);

    const restartedBridge = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    restartedBridge.ingest({ cmd: "blackout", on: false }, 100);
    const reconnected = applyOperatorSnapshot(controls, restartedBridge.snapshot(100));
    expect(reconnected.changed).toBe(true);
    expect(reconnected.next.blackout).toBe(false);
    expect(reconnected.next.localBlackoutLatch).toBe(false);
    expect(reconnected.next.lastBlackoutRev).toBe(1);
    expect(reconnected.next.lastInstanceId).toBe(
      restartedBridge.snapshot(100).operatorControl?.instanceId,
    );

    restartedBridge.ingest({ cmd: "intensity", value: 1.3 }, 150);
    const afterIntensity = applyOperatorSnapshot(reconnected.next, restartedBridge.snapshot(150));
    expect(afterIntensity.changed).toBe(true);
    expect(afterIntensity.next.blackout).toBe(false);
    expect(afterIntensity.next.intensity).toBe(1.3);
  });

  test("reconnecting to a restarted bridge keeps remote blackout when no release was sent on the new instance", () => {
    const oldBridge = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    oldBridge.ingest({ cmd: "blackout", on: true }, 10);

    let controls = applyOperatorSnapshot(createLocalDisplayControls(), oldBridge.snapshot(10)).next;
    expect(controls.blackout).toBe(true);
    controls = markBridgeDisconnected(controls);

    const restartedBridge = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    restartedBridge.ingest({ cmd: "intensity", value: 1.2 }, 100);
    const reconnected = applyOperatorSnapshot(controls, restartedBridge.snapshot(100));
    expect(reconnected.next.blackout).toBe(true);
    expect(reconnected.next.intensity).toBe(1.2);
    expect(reconnected.next.lastBlackoutRev).toBe(0);

    restartedBridge.ingest({ cmd: "blackout", on: false }, 200);
    const released = applyOperatorSnapshot(reconnected.next, restartedBridge.snapshot(200));
    expect(released.changed).toBe(true);
    expect(released.next.blackout).toBe(false);
    expect(released.next.lastBlackoutRev).toBe(1);
  });

  test("local blackout held during disconnect stays latched even if restarted bridge received a pre-reconnect release", () => {
    const oldBridge = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    oldBridge.ingest({ cmd: "blackout", on: false }, 10);

    let controls = applyOperatorSnapshot(createLocalDisplayControls(), oldBridge.snapshot(10)).next;
    controls = markBridgeDisconnected(controls);
    controls = setLocalBlackout(controls, true);

    const restartedBridge = createShowState(plan(1), fps([1]), cfg, { operatorAuthorized: true });
    restartedBridge.ingest({ cmd: "blackout", on: false }, 100);
    const reconnected = applyOperatorSnapshot(controls, restartedBridge.snapshot(100));
    expect(reconnected.next.blackout).toBe(true);
    expect(reconnected.next.localBlackoutLatch).toBe(true);
    expect(reconnected.next.lastBlackoutRev).toBe(1);

    restartedBridge.ingest({ cmd: "blackout", on: false }, 200);
    const released = applyOperatorSnapshot(reconnected.next, restartedBridge.snapshot(200));
    expect(released.changed).toBe(true);
    expect(released.next.blackout).toBe(false);
    expect(released.next.localBlackoutLatch).toBe(false);
    expect(released.next.lastBlackoutRev).toBe(2);
  });
});
