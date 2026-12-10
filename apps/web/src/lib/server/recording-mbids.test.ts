import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execute = vi.fn();
const readPromotedDueWorkPage = vi.fn();
const mbFetch = vi.fn();

vi.mock("./db", async () => {
  const actual = await vi.importActual<typeof import("./db")>("./db");
  const projectionMaintenance = (sql: string) =>
    sql.includes("insert into due_work") ||
    sql.includes("public_aggregate_state") ||
    sql.includes("artist_qualification_state") ||
    sql.includes("projection_repairs");

  return {
    ...actual,
    getDb: async () => ({
      batch: (statements: { args?: unknown[]; sql: string }[]) =>
        Promise.all(
          statements.map((statement) =>
            projectionMaintenance(statement.sql)
              ? Promise.resolve({ rows: [], rowsAffected: 1 })
              : execute(statement),
          ),
        ),
      execute,
    }),
  };
});

vi.mock("./musicbrainz", async () => {
  const actual = await vi.importActual<typeof import("./musicbrainz")>("./musicbrainz");

  return { ...actual, mbFetch };
});

vi.mock("./log", () => ({ logEvent: vi.fn() }));
vi.mock("./due-work-cutover", () => ({ readPromotedDueWorkPage }));

const { recordingMbidFromTrackId, resolveRecordingMbids } = await import("./recording-mbids");

beforeEach(() => {
  execute.mockReset();
  readPromotedDueWorkPage.mockReset().mockResolvedValue({ subjectIds: [] });
  mbFetch.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

function mbHit(id: string) {
  return { data: { recordings: [{ id }] }, rateLimited: false };
}

function seedPage<Row extends { track_id: string }>(rows: Row[]): void {
  readPromotedDueWorkPage.mockResolvedValueOnce({ subjectIds: rows.map((row) => row.track_id) });
  if (rows.length > 0) {
    execute.mockResolvedValueOnce({ rows });
  }
}

function seedPrefix(count: number, dryRun = false): void {
  seedPage(Array.from({ length: count }, (_, index) => ({ track_id: `mb_prefix-${index}` })));
  if (count > 0 && !dryRun) {
    execute.mockResolvedValueOnce({ rows: [], rowsAffected: count });
  }
}

const MB_MISS = { data: { recordings: [] }, rateLimited: false };
const MB_THROTTLE = { data: null, rateLimited: true };

describe("recordingMbidFromTrackId", () => {
  it("strips the mb_ prefix off a crawler-born track id", () => {
    expect(recordingMbidFromTrackId("mb_abc-123")).toBe("abc-123");
  });

  it("returns null for a Spotify-born track id (no prefix)", () => {
    expect(recordingMbidFromTrackId("6rqhFgbbKwnb9MLmUQDhG6")).toBeNull();
  });
});

describe("resolveRecordingMbids", () => {
  it("fills crawler history from the PK, then resolves the ISRC tail (hit + miss)", async () => {
    seedPrefix(3);
    seedPage([
      { isrc: "GBABC1200001", track_id: "spotifyA" },
      { isrc: "GBABC1200002", track_id: "spotifyB" },
    ]);
    execute.mockResolvedValue({ rows: [], rowsAffected: 1 });

    mbFetch.mockResolvedValueOnce(mbHit("rec-uuid-A"));
    mbFetch.mockResolvedValueOnce(MB_MISS);

    const result = await resolveRecordingMbids(10, false);

    expect(result.prefixStripped).toBe(3);
    expect(result.resolved).toEqual(["spotifyA"]);
    expect(result.missed).toEqual(["spotifyB"]);
    expect(result.failedCount).toBe(0);
    expect(result.rateLimited).toBe(false);
    expect(result.nextCursor).toBeNull();

    const prefixStrip = String(execute.mock.calls[0]?.[0].sql);
    const isrcWorklist = String(execute.mock.calls[2]?.[0].sql);
    expect(prefixStrip).toContain("where track_id in (");
    expect(isrcWorklist).toContain("where track_id in (");

    expect(mbFetch).toHaveBeenCalledWith("/isrc/GBABC1200001");
    expect(mbFetch).toHaveBeenCalledWith("/isrc/GBABC1200002");

    const writeSql = execute.mock.calls.slice(3).map((call) => String(call[0].sql));
    expect(writeSql.some((sql) => sql.includes("mb_recording_id = coalesce"))).toBe(true);
    expect(
      writeSql.some(
        (sql) =>
          sql.includes("set mb_recording_id_attempted_at = ?") &&
          !sql.includes("mb_recording_id = coalesce"),
      ),
    ).toBe(true);
  });

  it("circuit-breaks on a MusicBrainz throttle without stamping the row", async () => {
    seedPrefix(0);
    seedPage([{ isrc: "GBABC1200003", track_id: "spotifyC" }]);
    execute.mockResolvedValue({ rows: [] });

    mbFetch.mockResolvedValueOnce(MB_THROTTLE);

    const result = await resolveRecordingMbids(10, false);

    expect(result.rateLimited).toBe(true);
    expect(result.nextCursor).toBeNull();
    expect(result.resolvedCount).toBe(0);
    expect(result.missedCount).toBe(0);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("returns a cursor when a full page comes back (more to drain)", async () => {
    seedPrefix(0);
    seedPage([
      { isrc: "GBABC1200004", track_id: "spotifyD" },
      { isrc: "GBABC1200005", track_id: "spotifyE" },
    ]);
    execute.mockResolvedValue({ rows: [] });

    mbFetch.mockResolvedValue(mbHit("rec-uuid"));

    const result = await resolveRecordingMbids(2, false);

    expect(result.resolvedCount).toBe(2);
    expect(result.nextCursor).toBe("spotifyE");
  });

  it("skips the free prefix strip on a cursored (continuation) page", async () => {
    seedPage([]);

    const result = await resolveRecordingMbids(10, false, "spotifyM");

    expect(result.prefixStripped).toBe(0);
    expect(readPromotedDueWorkPage.mock.calls.map((call) => call[1])).toEqual(["mbid-isrc-lookup"]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("a dry run counts both worklists and touches no vendor or write", async () => {
    seedPrefix(7, true);
    seedPage([{ isrc: "GBABC1200006", track_id: "spotifyF" }]);

    const result = await resolveRecordingMbids(10, true);

    expect(result.dryRun).toBe(true);
    expect(result.prefixStripped).toBe(7);
    expect(result.resolved).toEqual(["spotifyF"]);
    expect(mbFetch).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(
      execute.mock.calls.every((call) => String(call[0].sql).includes("where track_id in (")),
    ).toBe(true);
  });
});

function mbIsrcs(...isrcs: string[]) {
  return { data: { isrcs }, rateLimited: false };
}

describe("resolveRecordingMbids — the ISRC refresh leg", () => {
  it("re-reads the stalest ISRC-less rows and fills the ISRC empty-only", async () => {
    seedPrefix(0);
    seedPage([]);
    seedPage([
      { mb_recording_id: "rec-1", track_id: "mb_rec1" },
      { mb_recording_id: "rec-2", track_id: "mb_rec2" },
    ]);
    execute.mockResolvedValue({ rows: [], rowsAffected: 1 });

    mbFetch.mockResolvedValueOnce(mbIsrcs("GBAYE1234567"));
    mbFetch.mockResolvedValueOnce(mbIsrcs());

    const result = await resolveRecordingMbids(10, false);

    expect(mbFetch).toHaveBeenCalledWith("/recording/rec-1?inc=isrcs");
    expect(mbFetch).toHaveBeenCalledWith("/recording/rec-2?inc=isrcs");
    expect(result.isrcRefreshed).toEqual(["mb_rec1"]);
    expect(result.isrcRefreshMissed).toEqual(["mb_rec2"]);

    const writes = execute.mock.calls
      .map((call) => call[0] as { args: unknown[]; sql: string })
      .filter((write) => write.sql.includes("update tracks"));
    expect(writes).toHaveLength(2);

    for (const write of writes) {
      expect(write.sql).toContain("set isrc = coalesce(isrc, ?)");
      expect(write.sql).toContain("isrc_attempted_at = ?");
    }

    expect(writes[0]?.args[0]).toBe("GBAYE1234567");
    expect(writes[1]?.args[0]).toBeNull();
  });

  it("does NOT run while the ISRC drain has work — the two legs never share a request's budget", async () => {
    seedPrefix(0);
    seedPage([{ isrc: "GBABC1200009", track_id: "spotifyZ" }]);
    execute.mockResolvedValue({ rows: [], rowsAffected: 1 });
    mbFetch.mockResolvedValueOnce(MB_MISS);

    const result = await resolveRecordingMbids(10, false);

    expect(result.isrcRefreshedCount).toBe(0);
    expect(result.isrcRefreshMissedCount).toBe(0);
    expect(mbFetch).toHaveBeenCalledTimes(1);
    expect(mbFetch).toHaveBeenCalledWith("/isrc/GBABC1200009");
  });

  it("does NOT run on a cursored continuation page (its stamps advance it, not a cursor)", async () => {
    seedPage([]);

    const result = await resolveRecordingMbids(10, false, "spotifyM");

    expect(result.isrcRefreshedCount).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("circuit-breaks on a MusicBrainz throttle mid-leg, stamping nothing for that row", async () => {
    seedPrefix(0);
    seedPage([]);
    seedPage([
      { mb_recording_id: "rec-a", track_id: "mb_a" },
      { mb_recording_id: "rec-b", track_id: "mb_b" },
    ]);
    execute.mockResolvedValue({ rows: [], rowsAffected: 1 });

    mbFetch.mockResolvedValueOnce(mbIsrcs("GBAYE7654321"));
    mbFetch.mockResolvedValueOnce(MB_THROTTLE);

    const result = await resolveRecordingMbids(10, false);

    expect(result.rateLimited).toBe(true);
    expect(result.isrcRefreshed).toEqual(["mb_a"]);
    const trackWrites = execute.mock.calls
      .map((call) => call[0] as { sql: string })
      .filter((write) => write.sql.includes("update tracks"));
    expect(trackWrites).toHaveLength(1);
  });

  it("a dry run reports the worklist it WOULD re-read, with no vendor call and no write", async () => {
    seedPrefix(0, true);
    seedPage([]);
    seedPage([{ mb_recording_id: "rec-d", track_id: "mb_dry" }]);

    const result = await resolveRecordingMbids(10, true);

    expect(result.isrcRefreshed).toEqual(["mb_dry"]);
    expect(mbFetch).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });

  function refreshWorklistLimit(): unknown {
    return readPromotedDueWorkPage.mock.calls
      .filter((call) => call[1] === "mbid-isrc-refresh")
      .at(-1)?.[2]?.limit;
  }

  it("the caller's cap only ever NARROWS the module's own ceiling", async () => {
    seedPrefix(0);
    seedPage([]);
    seedPage([]);

    await resolveRecordingMbids(10, false, undefined, 5);
    expect(refreshWorklistLimit()).toBe(5);

    execute.mockReset();
    seedPrefix(0);
    seedPage([]);
    seedPage([]);

    await resolveRecordingMbids(10, false, undefined, 500);
    expect(refreshWorklistLimit()).toBe(25);
  });

  it("a cap of 0 SKIPS the leg entirely — a knob whose off position works", async () => {
    seedPrefix(0);
    seedPage([]);
    execute.mockResolvedValue({ rows: [] });

    const result = await resolveRecordingMbids(10, false, undefined, 0);

    expect(readPromotedDueWorkPage.mock.calls.map((call) => call[1])).toEqual([
      "mbid-prefix-strip",
      "mbid-isrc-lookup",
    ]);
    expect(execute).not.toHaveBeenCalled();
    expect(mbFetch).not.toHaveBeenCalled();
    expect(result.isrcRefreshedCount).toBe(0);
  });
});

describe("parseIsrcRefreshLimit — the wire cap", () => {
  it("floors at 0, clamps at the ceiling, and never rejects", async () => {
    const { parseIsrcRefreshLimit } = await import("./orpc/admin-backfills");

    expect(parseIsrcRefreshLimit("0")).toBe(0);
    expect(parseIsrcRefreshLimit("5")).toBe(5);
    expect(parseIsrcRefreshLimit("25")).toBe(25);
    expect(parseIsrcRefreshLimit("500")).toBe(25);
    expect(parseIsrcRefreshLimit(undefined)).toBe(25);
    expect(parseIsrcRefreshLimit("")).toBe(25);
    expect(parseIsrcRefreshLimit("abc")).toBe(25);
    expect(parseIsrcRefreshLimit("-3")).toBe(25);
  });
});

describe("every statement binds exactly its placeholders", () => {
  it("holds across a full wet pass (strip + worklist + resolved + missed writes)", async () => {
    seedPrefix(2);
    seedPage([
      { isrc: "GBABC1200001", track_id: "spotifyA" },
      { isrc: "GBABC1200002", track_id: "spotifyB" },
    ]);
    execute.mockResolvedValue({ rows: [], rowsAffected: 1 });
    mbFetch.mockResolvedValueOnce(mbHit("rec-uuid-A"));
    mbFetch.mockResolvedValueOnce(MB_MISS);

    await resolveRecordingMbids(10, false);

    for (const [call] of execute.mock.calls as Array<[{ args?: unknown[]; sql: string }]>) {
      const placeholders = (call.sql.match(/\?/g) ?? []).length;

      expect({
        args: (call.args ?? []).length,
        placeholders,
        sql: call.sql.slice(0, 60),
      }).toMatchObject({ args: placeholders, placeholders });
    }
  });
});
