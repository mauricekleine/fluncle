import { describe, expect, it } from "vitest";
import { releaseDayUtc, releaseTodayUtc, releaseWindowLowerBound } from "./release-day";

describe("release day", () => {
  it("uses the UTC date at the instant", () => {
    expect(releaseTodayUtc(new Date("2026-09-30T23:59:59Z"))).toBe("2026-09-30");
    expect(releaseTodayUtc(new Date("2026-10-01T00:00:00Z"))).toBe("2026-10-01");
  });

  it("counts whole UTC days back across a month boundary", () => {
    expect(releaseDayUtc(new Date("2026-10-01T00:00:00Z"), 0)).toBe("2026-10-01");
    expect(releaseDayUtc(new Date("2026-10-01T00:00:00Z"), 30)).toBe("2026-09-01");
  });

  it("includes month and year precision on a window's first day", () => {
    expect(releaseWindowLowerBound("2026-10-01")).toBe("2026-10");
    expect(releaseWindowLowerBound("2026-01-01")).toBe("2026");
    expect(releaseWindowLowerBound("2026-10-02")).toBe("2026-10-02");
  });
});
