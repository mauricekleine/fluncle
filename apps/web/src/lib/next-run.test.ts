import { publicStatusCronSurfaces } from "@fluncle/registry";
import { describe, expect, it, vi } from "vitest";
import {
  estimateNextRun,
  formatCadence,
  formatCountdown,
  formatZonedTime,
  nextScheduledRun,
} from "./next-run";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const NOW = "2026-07-06T12:00:00.000Z";
const nowMs = new Date(NOW).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

describe("estimateNextRun", () => {
  it("returns lastSeen + cadence when that instant is still in the future", () => {
    const lastSeen = iso(nowMs - MINUTE);
    expect(estimateNextRun(lastSeen, 5 * MINUTE, NOW)).toBe(iso(nowMs + 4 * MINUTE));
  });

  it("rolls a stale estimate forward to the NEXT future tick (a coarse probe on a fast cron)", () => {
    const lastSeen = iso(nowMs - 8 * MINUTE);

    expect(estimateNextRun(lastSeen, 5 * MINUTE, NOW)).toBe(iso(nowMs + 2 * MINUTE));
  });

  it("steps strictly PAST now when lastSeen + k·cadence lands exactly on now", () => {
    const lastSeen = iso(nowMs - 5 * MINUTE);
    expect(estimateNextRun(lastSeen, 5 * MINUTE, NOW)).toBe(iso(nowMs + 5 * MINUTE));
  });

  it("resolves a months-stale timestamp on a weekly cadence in one hop", () => {
    const lastSeen = iso(nowMs - 30 * DAY);
    const next = estimateNextRun(lastSeen, 7 * DAY, NOW);
    expect(next).not.toBeNull();
    const nextMs = new Date(next ?? "").getTime();
    expect(nextMs).toBeGreaterThan(nowMs);

    expect(nextMs - nowMs).toBeLessThanOrEqual(7 * DAY);
    expect((nextMs - new Date(lastSeen).getTime()) % (7 * DAY)).toBe(0);
  });

  it("returns null for an unparseable last-seen timestamp (a never-run / missing stamp)", () => {
    expect(estimateNextRun("not-a-date", 5 * MINUTE, NOW)).toBeNull();
    expect(estimateNextRun("", 5 * MINUTE, NOW)).toBeNull();
  });

  it("returns null for a non-positive or non-finite cadence", () => {
    const lastSeen = iso(nowMs - MINUTE);
    expect(estimateNextRun(lastSeen, 0, NOW)).toBeNull();
    expect(estimateNextRun(lastSeen, -5 * MINUTE, NOW)).toBeNull();
    expect(estimateNextRun(lastSeen, Number.NaN, NOW)).toBeNull();
    expect(estimateNextRun(lastSeen, Number.POSITIVE_INFINITY, NOW)).toBeNull();
  });

  it("returns null for an unparseable now", () => {
    expect(estimateNextRun(iso(nowMs), 5 * MINUTE, "nope")).toBeNull();
  });
});

describe("formatCountdown", () => {
  it("renders whole minutes under an hour", () => {
    expect(formatCountdown(iso(nowMs + 4 * MINUTE), NOW)).toBe("in 4m");
    expect(formatCountdown(iso(nowMs + 59 * MINUTE), NOW)).toBe("in 59m");
  });

  it("renders whole hours under a day", () => {
    expect(formatCountdown(iso(nowMs + 3 * HOUR), NOW)).toBe("in 3h");
    expect(formatCountdown(iso(nowMs + 23 * HOUR + 30 * MINUTE), NOW)).toBe("in 23h");
  });

  it("renders whole days beyond a day", () => {
    expect(formatCountdown(iso(nowMs + 7 * DAY), NOW)).toBe("in 7d");
  });

  it("reads 'imminent' under a minute out, at now, or already past", () => {
    expect(formatCountdown(iso(nowMs + 30_000), NOW)).toBe("imminent");
    expect(formatCountdown(NOW, NOW)).toBe("imminent");
    expect(formatCountdown(iso(nowMs - 5 * MINUTE), NOW)).toBe("imminent");
    expect(formatCountdown("not-a-date", NOW)).toBe("imminent");
  });
});

describe("formatCadence", () => {
  it("uses the largest clean whole unit", () => {
    expect(formatCadence(5 * MINUTE)).toBe("5m");
    expect(formatCadence(30 * MINUTE)).toBe("30m");
    expect(formatCadence(60 * MINUTE)).toBe("1h");
    expect(formatCadence(24 * HOUR)).toBe("1d");
    expect(formatCadence(7 * DAY)).toBe("7d");
  });

  it("floors a non-whole cadence to minutes and guards a bad input", () => {
    expect(formatCadence(90_000)).toBe("1m");
    expect(formatCadence(0)).toBe("");
    expect(formatCadence(-1)).toBe("");
    expect(formatCadence(Number.NaN)).toBe("");
  });
});

describe("nextScheduledRun", () => {
  const AUDIT = { time: "01:00", tz: "Europe/Amsterdam" };
  const NEWSLETTER = { time: "15:00", tz: "Europe/Amsterdam", weekday: 5 };

  it("needs at most two formatters per zone for the public status schedule", () => {
    const zones = new Set<string>();
    const formatters = vi.spyOn(Intl, "DateTimeFormat");

    try {
      for (const surface of publicStatusCronSurfaces()) {
        const schedule = surface.probeConfig?.schedule;
        if (schedule) {
          zones.add(schedule.tz);
          const next = nextScheduledRun(schedule, NOW);
          expect(formatZonedTime(next ?? "", schedule.tz)).toContain(schedule.time);
        }
      }

      expect(zones.size).toBeGreaterThan(0);
      expect(formatters.mock.calls.length).toBeLessThanOrEqual(2 * zones.size);
    } finally {
      formatters.mockRestore();
    }
  });

  it("daily 01:00 Amsterdam in SUMMER resolves to 23:00 UTC (CEST = UTC+2)", () => {
    expect(nextScheduledRun(AUDIT, "2026-07-09T10:00:00.000Z")).toBe("2026-07-09T23:00:00.000Z");
  });

  it("returns today's fire when it is still ahead", () => {
    expect(nextScheduledRun(AUDIT, "2026-07-08T22:30:00.000Z")).toBe("2026-07-08T23:00:00.000Z");
  });

  it("daily 01:00 Amsterdam in WINTER resolves to 00:00 UTC (CET = UTC+1)", () => {
    expect(nextScheduledRun(AUDIT, "2026-01-15T10:00:00.000Z")).toBe("2026-01-16T00:00:00.000Z");
  });

  it("weekly Friday 15:00 Amsterdam fires the NEXT Friday (13:00 UTC in summer)", () => {
    expect(nextScheduledRun(NEWSLETTER, "2026-07-09T10:00:00.000Z")).toBe(
      "2026-07-10T13:00:00.000Z",
    );
  });

  it("returns the weekday's fire when it is still ahead", () => {
    expect(nextScheduledRun(NEWSLETTER, "2026-07-10T10:00:00.000Z")).toBe(
      "2026-07-10T13:00:00.000Z",
    );
  });

  it("rolls to next week once the weekday's time has passed", () => {
    expect(nextScheduledRun(NEWSLETTER, "2026-07-10T14:00:00.000Z")).toBe(
      "2026-07-17T13:00:00.000Z",
    );
  });

  it("uses the offset at the scheduled time across both Amsterdam clock changes", () => {
    const schedule = { time: "03:20", tz: "Europe/Amsterdam" };

    expect(nextScheduledRun(schedule, "2026-03-29T00:55:00Z")).toBe("2026-03-29T01:20:00.000Z");
    expect(nextScheduledRun(schedule, "2026-10-25T00:55:00Z")).toBe("2026-10-25T02:20:00.000Z");
  });

  it("keeps the next instant and local date together when switching zones", () => {
    const now = "2026-07-06T03:00:00Z";

    for (const [tz, expected, label] of [
      ["Europe/Amsterdam", "2026-07-06T22:15:00.000Z", "Jul 7, 00:15 Amsterdam"],
      ["UTC", "2026-07-07T00:15:00.000Z", "Jul 7, 00:15 UTC"],
      ["Asia/Kathmandu", "2026-07-06T18:30:00.000Z", "Jul 7, 00:15 Kathmandu"],
      ["America/New_York", "2026-07-06T04:15:00.000Z", "Jul 6, 00:15 New York"],
      ["Europe/Amsterdam", "2026-07-06T22:15:00.000Z", "Jul 7, 00:15 Amsterdam"],
    ] as const) {
      expect(nextScheduledRun({ time: "00:15", tz }, now)).toBe(expected);
      expect(formatZonedTime(expected, tz)).toBe(label);
    }
  });

  it("rejects unknown zones only after validating the input time", () => {
    const tz = "Invalid/Zone";

    expect(() => nextScheduledRun({ time: "01:00", tz }, NOW)).toThrow(RangeError);
    expect(() => formatZonedTime(NOW, tz)).toThrow(RangeError);
    expect(nextScheduledRun({ time: "oops", tz }, NOW)).toBeNull();
    expect(formatZonedTime("not-a-date", tz)).toBe("");
  });

  it("returns null on an unusable time or now", () => {
    expect(nextScheduledRun({ time: "oops", tz: "Europe/Amsterdam" }, NOW)).toBeNull();
    expect(nextScheduledRun(AUDIT, "not-a-date")).toBeNull();
  });
});

describe("formatZonedTime", () => {
  it("renders the instant in its own zone with a city label", () => {
    expect(formatZonedTime("2026-07-09T23:00:00.000Z", "Europe/Amsterdam")).toBe(
      "Jul 10, 01:00 Amsterdam",
    );

    expect(formatZonedTime("2026-07-10T13:00:00.000Z", "Europe/Amsterdam")).toBe(
      "Jul 10, 15:00 Amsterdam",
    );
  });

  it("returns empty on a bad instant", () => {
    expect(formatZonedTime("not-a-date", "Europe/Amsterdam")).toBe("");
  });
});
