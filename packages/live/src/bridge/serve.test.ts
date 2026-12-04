import { describe, expect, test } from "bun:test";

import { type PlanEntry } from "../contract";
import { type AdminAuth } from "./plan";
import { REMOTE_HTML } from "./remote";
import {
  extractOperatorToken,
  ingestAuthorizedCommand,
  isOperatorAuthorized,
  parseCommand,
  parsePlanArg,
  selectVjIndex,
  shouldFingerprintFullSong,
} from "./serve";
import { createShowState } from "./state";
import { type ShuffleBag, type VjTransition } from "./vj";

describe("parsePlanArg", () => {
  test("flag form — `--plan <id>` (the shape run show passes)", () => {
    expect(parsePlanArg(["--plan", "019.F.1A"])).toBe("019.F.1A");
  });

  test("positional form — a bare id", () => {
    expect(parsePlanArg(["019.F.1A"])).toBe("019.F.1A");
  });

  test("env form — nothing on the argv falls back to FLUNCLE_PLAN_MIXTAPE", () => {
    expect(parsePlanArg([], "019.F.1A")).toBe("019.F.1A");
  });

  test("absent — no argv, no env → undefined (buildPlan then serves the fixture floor)", () => {
    expect(parsePlanArg([], undefined)).toBeUndefined();
  });

  test("the flag wins over the env fallback", () => {
    expect(parsePlanArg(["--plan", "020.F.2B"], "019.F.1A")).toBe("020.F.2B");
  });

  test("a dangling `--plan` with no value falls through to the env, not the literal flag", () => {
    expect(parsePlanArg(["--plan"], "019.F.1A")).toBe("019.F.1A");
  });

  test("an unrelated flag is skipped; a later positional id still resolves", () => {
    expect(parsePlanArg(["--one-mac", "019.F.1A"])).toBe("019.F.1A");
  });

  test("the RANDOM-VJ sentinel resolves through both forms (`--plan all` / bare `all`)", () => {
    expect(parsePlanArg(["--plan", "all"])).toBe("all");
    expect(parsePlanArg(["all"])).toBe("all");
  });
});

describe("parseCommand (the WS never-crash rail)", () => {
  test("passes the no-payload commands through", () => {
    expect(parseCommand({ cmd: "advance" })).toEqual({ cmd: "advance" });
    expect(parseCommand({ cmd: "rewind" })).toEqual({ cmd: "rewind" });
  });

  test("goto requires a finite numeric index", () => {
    expect(parseCommand({ cmd: "goto", index: 3 })).toEqual({ cmd: "goto", index: 3 });
    expect(parseCommand({ cmd: "goto" })).toBeNull();
    expect(parseCommand({ cmd: "goto", index: "3" })).toBeNull();
    expect(parseCommand({ cmd: "goto", index: Number.NaN })).toBeNull();
  });

  test("blackout requires a boolean", () => {
    expect(parseCommand({ cmd: "blackout", on: true })).toEqual({ cmd: "blackout", on: true });
    expect(parseCommand({ cmd: "blackout", on: "yes" })).toBeNull();
    expect(parseCommand({ cmd: "blackout" })).toBeNull();
  });

  test("intensity requires a finite number", () => {
    expect(parseCommand({ cmd: "intensity", value: 1.2 })).toEqual({
      cmd: "intensity",
      value: 1.2,
    });
    expect(parseCommand({ cmd: "intensity", value: Number.POSITIVE_INFINITY })).toBeNull();
    expect(parseCommand({ cmd: "intensity" })).toBeNull();
  });

  test("heartbeat requires a finite renderFrame", () => {
    expect(parseCommand({ cmd: "heartbeat", renderFrame: 7 })).toEqual({
      cmd: "heartbeat",
      renderFrame: 7,
    });
    expect(parseCommand({ cmd: "heartbeat", renderFrame: Number.NaN })).toBeNull();
  });

  test("mel requires a finite timestamp and an array frame and preserves finite rms", () => {
    expect(parseCommand({ cmd: "mel", frame: [1, 2, 3], t: 0 })).toEqual({
      cmd: "mel",
      frame: [1, 2, 3],
      t: 0,
    });
    expect(parseCommand({ cmd: "mel", frame: [1, 2, 3], rms: 0.6, t: 100 })).toEqual({
      cmd: "mel",
      frame: [1, 2, 3],
      rms: 0.6,
      t: 100,
    });
    expect(parseCommand({ cmd: "mel", frame: [1, 2, 3], rms: Number.NaN, t: 100 })).toEqual({
      cmd: "mel",
      frame: [1, 2, 3],
      t: 100,
    });
    expect(parseCommand({ cmd: "mel", frame: [1, 2, 3], rms: "0.6", t: 100 })).toEqual({
      cmd: "mel",
      frame: [1, 2, 3],
      t: 100,
    });
    expect(parseCommand({ cmd: "mel", t: 0 })).toBeNull();
    expect(parseCommand({ cmd: "mel", frame: [1, 2, 3] })).toBeNull();
    expect(parseCommand({ cmd: "mel", frame: "not-an-array", t: 0 })).toBeNull();
  });

  test("non-objects and unknown commands are dropped", () => {
    expect(parseCommand(null)).toBeNull();
    expect(parseCommand(42)).toBeNull();
    expect(parseCommand("advance")).toBeNull();
    expect(parseCommand({ cmd: "explode" })).toBeNull();
    expect(parseCommand({})).toBeNull();
  });
});

describe("operator authorization boundary (LAN peer blackout/intensity protection)", () => {
  const token = "op-secret-token-1234";

  test("rejects unauthenticated LAN peers and cross-origin browser connections", () => {
    expect(
      isOperatorAuthorized({ origin: null, remoteAddress: "192.168.1.42", token: null }, token),
    ).toBe(false);
    expect(
      isOperatorAuthorized(
        { origin: "http://192.168.1.10:4180", remoteAddress: "192.168.1.42", token: "wrong" },
        token,
      ),
    ).toBe(false);
    expect(
      isOperatorAuthorized(
        { origin: "https://evil.example", remoteAddress: "127.0.0.1", token: null },
        token,
      ),
    ).toBe(false);
  });

  test("authorizes loopback glass/CLI and LAN remotes carrying the operator token", () => {
    expect(
      isOperatorAuthorized({ origin: null, remoteAddress: "127.0.0.1", token: null }, token),
    ).toBe(true);
    expect(
      isOperatorAuthorized(
        { origin: "http://localhost:4173", remoteAddress: "::1", token: null },
        token,
      ),
    ).toBe(true);
    expect(
      isOperatorAuthorized(
        { origin: "http://192.168.1.10:4180", remoteAddress: "192.168.1.42", token },
        token,
      ),
    ).toBe(true);
  });

  test("extracts operator token from Authorization bearer header or query string", () => {
    const bearerReq = new Request("http://192.168.1.10:4180/state", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(extractOperatorToken(bearerReq, new URL(bearerReq.url))).toBe(token);

    const queryReq = new Request(`http://192.168.1.10:4180/state?token=${token}`);
    expect(extractOperatorToken(queryReq, new URL(queryReq.url))).toBe(token);
  });

  test("unauthorized socket cannot release blackout or alter intensity via command ingestion", () => {
    const plan: PlanEntry[] = [{ artists: ["A"], logId: "T0", title: "Track 0" }];
    const state = createShowState(
      plan,
      [{ frames: null, logId: "T0" }],
      {},
      { operatorAuthorized: true },
    );
    expect(ingestAuthorizedCommand(state, { cmd: "blackout", on: true }, true, 100)).toBe(true);
    expect(state.snapshot(100).blackout).toBe(true);

    expect(ingestAuthorizedCommand(state, { cmd: "blackout", on: false }, false, 200)).toBe(false);
    expect(ingestAuthorizedCommand(state, { cmd: "intensity", value: 1.5 }, false, 200)).toBe(
      false,
    );
    const snap = state.snapshot(200);
    expect(snap.blackout).toBe(true);
    expect(snap.intensity).toBe(1);
    expect(snap.operatorControl).toEqual({
      authorized: true,
      blackoutRev: 1,
      instanceId: expect.any(String),
      intensityRev: 0,
      rev: 1,
    });
  });

  test("phone remote HTML explains how to connect with the startup token and after bridge restarts", () => {
    expect(REMOTE_HTML).toContain("Token required");
    expect(REMOTE_HTML).toContain("/remote?token=");
    expect(REMOTE_HTML).toContain("FLUNCLE_BRIDGE_TOKEN");
    expect(REMOTE_HTML).toContain("/health");
  });
});

describe("shouldFingerprintFullSong", () => {
  const auth: AdminAuth = { base: "https://www.fluncle.com", token: "t" };

  test("token + flag on → full song", () => {
    expect(shouldFingerprintFullSong(auth, "1")).toBe(true);
    expect(shouldFingerprintFullSong(auth, "true")).toBe(true);
    expect(shouldFingerprintFullSong(auth, "TRUE")).toBe(true);
  });

  test("token + no flag → preview (the default, the merge no-op)", () => {
    expect(shouldFingerprintFullSong(auth, undefined)).toBe(false);
    expect(shouldFingerprintFullSong(auth, "")).toBe(false);
    expect(shouldFingerprintFullSong(auth, "0")).toBe(false);
    expect(shouldFingerprintFullSong(auth, "yes")).toBe(false);
  });

  test("no token + flag on → preview (no credential to authorize the private fetch)", () => {
    expect(shouldFingerprintFullSong(null, "1")).toBe(false);
    expect(shouldFingerprintFullSong(null, "true")).toBe(false);
  });

  test("neither → preview", () => {
    expect(shouldFingerprintFullSong(null, undefined)).toBe(false);
  });
});

describe("selectVjIndex (the closed-loop match-vs-fallback decision)", () => {
  const plan: PlanEntry[] = [
    { artists: ["Some One"], bpm: 140, key: "A minor", logId: "000.1.0A", title: "A Decoy" },
    { artists: ["Technimatic"], bpm: 172.56, key: "G major", logId: "019.1.7X", title: "Strength" },
    {
      artists: ["Netsky"],
      bpm: 171.09,
      key: "C minor",
      logId: "011.1.6E",
      title: "I See The Future In Your Eyes",
    },
  ];

  function fakeBag(nextValue: number): {
    bag: ShuffleBag;
    calls: { next: number; taken: number[] };
  } {
    const calls = { next: 0, taken: [] as number[] };
    const bag: ShuffleBag = {
      next: () => {
        calls.next++;
        return nextValue;
      },
      size: plan.length,
      take: (i: number) => {
        calls.taken.push(i);
        return true;
      },
    };
    return { bag, calls };
  }

  test("identity that resolves → its plan index, via MATCH, and the index is taken from the bag", () => {
    const { bag, calls } = fakeBag(0);
    const msg: VjTransition = {
      deck: 1,
      identity: { artist: "Technimatic", bpm: 174, key: "6A", title: "Strength (Original Mix)" },
    };
    const sel = selectVjIndex(msg, plan, bag);
    expect(sel).toEqual({
      index: 1,
      logId: "019.1.7X",
      reason: expect.any(String),
      score: expect.any(Number),
      via: "match",
    });
    expect(calls.taken).toEqual([1]);
    expect(calls.next).toBe(0);
  });

  test("the deck-2 ground truth resolves to 011.1.6E (truncated OCR title + Camelot key)", () => {
    const { bag } = fakeBag(0);
    const msg: VjTransition = {
      deck: 2,
      identity: { artist: "Netsky", bpm: 173, key: "5A", title: "I See The Future" },
    };
    const sel = selectVjIndex(msg, plan, bag);
    expect(sel.via).toBe("match");
    if (sel.via === "match") {
      expect(sel.logId).toBe("011.1.6E");
      expect(sel.index).toBe(2);
    }
  });

  test("no identity → the next shuffle draw, via FALLBACK (never a match)", () => {
    const { bag, calls } = fakeBag(2);
    const sel = selectVjIndex({ deck: 1 }, plan, bag);
    expect(sel).toEqual({ index: 2, reason: expect.any(String), via: "fallback" });
    expect(calls.next).toBe(1);
    expect(calls.taken).toEqual([]);
  });

  test("identity that resolves to nothing (not a finding) → FALLBACK draw, not the wrong finding", () => {
    const { bag, calls } = fakeBag(0);
    const msg: VjTransition = {
      deck: 2,
      identity: { artist: "Nobody At All", title: "A Track That Is Not In The Archive" },
    };
    const sel = selectVjIndex(msg, plan, bag);
    expect(sel.via).toBe("fallback");
    expect(calls.next).toBe(1);
    expect(calls.taken).toEqual([]);
  });

  test("a remix of a finding must NOT resolve to the original — FALLBACK, never the wrong finding", () => {
    const { bag } = fakeBag(0);
    const msg: VjTransition = {
      deck: 1,
      identity: { artist: "Technimatic", title: "Strength (Some Remix)" },
    };
    const sel = selectVjIndex(msg, plan, bag);
    expect(sel.via).toBe("fallback");
  });
});
