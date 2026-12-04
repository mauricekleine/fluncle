import { createClient, type InStatement } from "@libsql/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_DB_CONCURRENCY } from "../database-concurrency";
import {
  type RadioScheduleEntry,
  radioScheduleFingerprint,
  resolveRadioSlot,
} from "../radio-schedule";
import { getRadioEligibleTracks, getRadioScheduleAnchor, getRandomRadioTrack } from "./tracks";

const execute = vi.hoisted(() => vi.fn());

vi.mock("./db", () => ({
  getDb: async () => ({ execute }),
  typedRow: <T extends object>(rows: T[]) => rows[0],
  typedRows: <T extends object>(rows: T[]) => rows,
}));

type StoredTrack = {
  observation_audio_url: string | null;
  title: string;
  track_id: string;
  video_squared_at: string | null;
};

const archive: StoredTrack[] = [
  {
    observation_audio_url: "https://found.fluncle.com/003.1.1A/observation.mp3",
    title: "Eligible",
    track_id: "track-eligible",
    video_squared_at: "2026-06-10T00:00:00.000Z",
  },

  {
    observation_audio_url: null,
    title: "No Observation",
    track_id: "track-no-observation",
    video_squared_at: "2026-06-09T00:00:00.000Z",
  },

  {
    observation_audio_url: "https://found.fluncle.com/002.5.9Z/observation.mp3",
    title: "Not Squared",
    track_id: "track-not-squared",
    video_squared_at: null,
  },

  {
    observation_audio_url: null,
    title: "Bare",
    track_id: "track-bare",
    video_squared_at: null,
  },
];

function baseRow(stored: StoredTrack) {
  return {
    ...stored,
    added_at: "2026-06-10T00:00:00.000Z",
    added_to_spotify: 1,
    album: "Album",
    album_image_url: "https://example.com/cover.jpg",
    artists_json: JSON.stringify(["Some Artist"]),
    bpm: 174,
    duration_ms: 180000,
    enrichment_status: "done",
    features_json: null,
    galaxy_name: "The Liquid Deep",
    galaxy_slug: "the-liquid-deep",
    in_release_id: null,
    isrc: null,
    key: "F",
    label: "Some Label",
    log_id: "003.1.1A",
    note: null,
    observation_duration_ms: 30000,
    observation_generated_at: "2026-06-10T00:00:00.000Z",
    popularity: null,
    posted_to_telegram: 1,
    preview_url: null,
    release_date: "2026-01-01",
    spotify_url: `https://open.spotify.com/track/${stored.track_id}`,
    tiktok_url: null,
    updated_at: null,
    video_grain: null,
    video_model: null,
    video_model_reasoning: null,
    video_palette: null,
    video_register: null,
    video_url: "https://found.fluncle.com/003.1.1A/footage.mp4",
    video_vehicle: null,
    youtube_url: null,
  };
}

function runEligibleQuery() {
  const eligible = archive.filter(
    (t) => t.video_squared_at !== null && t.observation_audio_url !== null,
  );

  if (eligible.length === 0) {
    return [];
  }
  const picked = eligible[Math.floor(Math.random() * eligible.length)];
  if (picked === undefined) {
    throw new Error("expected a picked eligible track");
  }
  return [baseRow(picked)];
}

const randomSpy = vi.spyOn(Math, "random");

beforeEach(() => {
  execute.mockReset();
  randomSpy.mockReset().mockReturnValue(0);
  execute.mockImplementation(async (query: { sql: string }) => {
    // oxlint-disable-next-line vitest/no-standalone-expect
    expect(query.sql).toContain("video_squared_at is not null");
    // oxlint-disable-next-line vitest/no-standalone-expect
    expect(query.sql).toContain("observation_audio_url is not null");

    return { rows: runEligibleQuery() };
  });
});

describe("getRandomRadioTrack", () => {
  it("only ever returns a radio-eligible finding (squared + observed)", async () => {
    for (let i = 0; i < 50; i++) {
      randomSpy.mockReturnValue(i / 50);

      const track = await getRandomRadioTrack();

      expect(track?.trackId).toBe("track-eligible");
    }
  });

  it("maps the row through toTrackListItem (versioned observation URL + galaxy)", async () => {
    const track = await getRandomRadioTrack();

    expect(track?.logId).toBe("003.1.1A");

    expect(track?.observationAudioUrl).toContain("observation.mp3?v=");

    expect(track?.videoSquaredAt).toBe("2026-06-10T00:00:00.000Z");

    expect(track?.galaxy).toEqual({ name: "The Liquid Deep", slug: "the-liquid-deep" });
  });

  it("draws the random finding by id before hydrating the one row it returns", async () => {
    await getRandomRadioTrack();

    const call: unknown = execute.mock.calls[0]?.[0];
    const sql = typeof call === "object" && call !== null && "sql" in call ? String(call.sql) : "";
    const pick = sql.slice(sql.indexOf("select picked.track_id"));

    expect(pick).toContain("order by random() limit 1");
    expect(pick).toContain("picked.video_squared_at is not null");
    expect(pick).not.toContain("galaxy_name");
    expect(sql.slice(0, sql.indexOf("select picked.track_id"))).not.toContain("random()");
  });

  it("returns undefined when no finding is eligible", async () => {
    execute.mockResolvedValueOnce({ rows: [] });

    expect(await getRandomRadioTrack()).toBeUndefined();
  });
});

describe("getRadioScheduleAnchor", () => {
  const TRACK_A: RadioScheduleEntry = {
    logId: "001.1.1A",
    observationDurationMs: 50_000,
    observationGeneratedAt: "2026-06-08T00:00:00.000Z",
    trackId: "track-a",
  };
  const TRACK_B: RadioScheduleEntry = {
    logId: "002.1.1B",
    observationDurationMs: 50_000,
    observationGeneratedAt: "2026-06-09T00:00:00.000Z",
    trackId: "track-b",
  };
  const TRACK_C: RadioScheduleEntry = {
    logId: "003.1.1C",
    observationDurationMs: 25_000,
    observationGeneratedAt: "2026-06-10T00:00:00.000Z",
    trackId: "track-c",
  };

  function wireRadioScheduleStore(initial?: { epoch_ms: number; version: string }) {
    let row = initial;
    execute.mockReset();
    execute.mockImplementation(async (query: { args?: unknown[]; sql: string }) => {
      if (query.sql.includes("select epoch_ms, version from radio_schedule")) {
        return { rows: row ? [row] : [] };
      }
      if (query.sql.includes("insert into radio_schedule")) {
        const [epochMs, , version] = query.args ?? [];
        row = { epoch_ms: Number(epochMs), version: String(version) };
        return { rows: [] };
      }
      return { rows: [] };
    });
    return () => row;
  }

  it("keeps serving the active 100 s schedule until its old loop ends, then switches at cutover", async () => {
    wireRadioScheduleStore({
      epoch_ms: 1_000_000,
      version: "2:2026-06-09T00:00:00.000Z#loop=100000",
    });

    const grown = [TRACK_A, TRACK_B, TRACK_C];
    const nextVersion = radioScheduleFingerprint(grown);

    const atGrowth = await getRadioScheduleAnchor(grown, 1_040_000);
    expect(atGrowth.epochMs).toBe(1_000_000);
    expect(atGrowth.version).toBe("2:2026-06-09T00:00:00.000Z");
    expect(atGrowth.cutoverEpochMs).toBe(1_100_000);
    expect(atGrowth.entries).toEqual([TRACK_A, TRACK_B]);

    const slotAtGrowth = resolveRadioSlot(atGrowth.entries ?? grown, atGrowth.epochMs, 1_040_000);
    expect(slotAtGrowth?.current.trackId).toBe("track-a");
    expect(slotAtGrowth?.offsetMs).toBe(40_000);
    expect(slotAtGrowth?.next.trackId).toBe("track-b");

    const beforeCutover = await getRadioScheduleAnchor(grown, 1_099_999);
    expect(beforeCutover.epochMs).toBe(1_000_000);
    expect(beforeCutover.version).toBe("2:2026-06-09T00:00:00.000Z");
    expect(beforeCutover.cutoverEpochMs).toBe(1_100_000);

    const slotBeforeCutover = resolveRadioSlot(
      beforeCutover.entries ?? grown,
      beforeCutover.epochMs,
      1_099_999,
    );
    expect(slotBeforeCutover?.current.trackId).toBe("track-b");
    expect(slotBeforeCutover?.offsetMs).toBe(49_999);
    expect(slotBeforeCutover?.next.trackId).toBe("track-a");

    const atCutover = await getRadioScheduleAnchor(grown, 1_100_000);
    expect(atCutover.epochMs).toBe(1_100_000);
    expect(atCutover.version).toBe(nextVersion);
    expect(atCutover.cutoverEpochMs).toBeUndefined();
    expect(atCutover.entries).toEqual(grown);

    const slotAtCutover = resolveRadioSlot(
      atCutover.entries ?? grown,
      atCutover.epochMs,
      1_100_000,
    );
    expect(slotAtCutover?.current.trackId).toBe("track-a");
    expect(slotAtCutover?.offsetMs).toBe(0);
    expect(slotAtCutover?.next.trackId).toBe("track-b");

    const slotInNewTrack = resolveRadioSlot(
      atCutover.entries ?? grown,
      atCutover.epochMs,
      1_200_000,
    );
    expect(slotInNewTrack?.current.trackId).toBe("track-c");
    expect(slotInNewTrack?.offsetMs).toBe(0);
  });

  it("upgrades an existing unsuffixed row on matching read so its first growth uses the old loop duration", async () => {
    const readStored = wireRadioScheduleStore({
      epoch_ms: 1_000_000,
      version: "2:2026-06-09T00:00:00.000Z",
    });

    const initial = [TRACK_A, TRACK_B];
    const matched = await getRadioScheduleAnchor(initial, 1_010_000);
    expect(matched.epochMs).toBe(1_000_000);
    expect(matched.version).toBe("2:2026-06-09T00:00:00.000Z");
    expect(readStored()?.version).not.toBe("2:2026-06-09T00:00:00.000Z");

    const grown = [TRACK_A, TRACK_B, TRACK_C];
    const nextVersion = radioScheduleFingerprint(grown);

    const atGrowth = await getRadioScheduleAnchor(grown, 1_040_000);
    expect(atGrowth.epochMs).toBe(1_000_000);
    expect(atGrowth.version).toBe("2:2026-06-09T00:00:00.000Z");
    expect(atGrowth.cutoverEpochMs).toBe(1_100_000);

    const slotBeforeCutover = resolveRadioSlot(
      atGrowth.entries ?? grown,
      atGrowth.epochMs,
      1_099_999,
    );
    expect(slotBeforeCutover?.current.trackId).toBe("track-b");
    expect(slotBeforeCutover?.offsetMs).toBe(49_999);

    const atCutover = await getRadioScheduleAnchor(grown, 1_100_000);
    expect(atCutover.epochMs).toBe(1_100_000);
    expect(atCutover.version).toBe(nextVersion);
    const slotAtCutover = resolveRadioSlot(
      atCutover.entries ?? grown,
      atCutover.epochMs,
      1_100_000,
    );
    expect(slotAtCutover?.current.trackId).toBe("track-a");
    expect(slotAtCutover?.offsetMs).toBe(0);
  });

  it("derives the persisted fingerprint from the single catalogue read so interleaved eligibility never drops C after cutover", async () => {
    const catalogueRows = [
      {
        log_id: TRACK_A.logId,
        observation_duration_ms: TRACK_A.observationDurationMs,
        observation_generated_at: TRACK_A.observationGeneratedAt,
        track_id: TRACK_A.trackId,
      },
      {
        log_id: TRACK_B.logId,
        observation_duration_ms: TRACK_B.observationDurationMs,
        observation_generated_at: TRACK_B.observationGeneratedAt,
        track_id: TRACK_B.trackId,
      },
    ];
    let scheduleRow: { epoch_ms: number; version: string } | undefined;

    execute.mockReset();
    execute.mockImplementation(async (query: { args?: unknown[]; sql: string }) => {
      if (query.sql.includes("from findings")) {
        return { rows: [...catalogueRows] };
      }
      if (query.sql.includes("select epoch_ms, version from radio_schedule")) {
        return { rows: scheduleRow ? [scheduleRow] : [] };
      }
      if (query.sql.includes("insert into radio_schedule")) {
        const [epochMs, , version] = query.args ?? [];
        scheduleRow = { epoch_ms: Number(epochMs), version: String(version) };
        return { rows: [] };
      }
      return { rows: [] };
    });

    const initialEntries = await getRadioEligibleTracks();
    const initialAnchor = await getRadioScheduleAnchor(initialEntries, 1_000_000);
    expect(initialAnchor.entries).toEqual([TRACK_A, TRACK_B]);

    const preInsertRead = await getRadioEligibleTracks();
    catalogueRows.push({
      log_id: TRACK_C.logId,
      observation_duration_ms: TRACK_C.observationDurationMs,
      observation_generated_at: TRACK_C.observationGeneratedAt,
      track_id: TRACK_C.trackId,
    });

    const interleavedAnchor = await getRadioScheduleAnchor(preInsertRead, 1_040_000);
    expect(interleavedAnchor.version).toBe("2:2026-06-09T00:00:00.000Z");
    expect(interleavedAnchor.entries).toEqual([TRACK_A, TRACK_B]);
    expect(interleavedAnchor.cutoverEpochMs).toBeUndefined();

    const afterInsertRead = await getRadioEligibleTracks();
    const stagedAnchor = await getRadioScheduleAnchor(afterInsertRead, 1_050_000);
    expect(stagedAnchor.cutoverEpochMs).toBe(1_100_000);
    expect(stagedAnchor.entries).toEqual([TRACK_A, TRACK_B]);

    const afterCutoverRead = await getRadioEligibleTracks();
    const promotedAnchor = await getRadioScheduleAnchor(afterCutoverRead, 1_100_000);
    expect(promotedAnchor.version).toBe("3:2026-06-10T00:00:00.000Z");
    expect(promotedAnchor.entries).toEqual([TRACK_A, TRACK_B, TRACK_C]);
  });

  it("recovers even if a stored pending snapshot had a stale queue under the matching fingerprint", async () => {
    wireRadioScheduleStore({
      epoch_ms: 1_000_000,
      version: JSON.stringify({
        active: {
          entries: [TRACK_A, TRACK_B],
          epochMs: 1_000_000,
          loopDurationMs: 100_000,
          version: "2:2026-06-09T00:00:00.000Z",
        },
        pending: {
          entries: [TRACK_A, TRACK_B],
          epochMs: 1_100_000,
          loopDurationMs: 100_000,
          version: "3:2026-06-10T00:00:00.000Z",
        },
      }),
    });

    const grown = [TRACK_A, TRACK_B, TRACK_C];
    const atCutover = await getRadioScheduleAnchor(grown, 1_100_000);
    expect(atCutover.version).toBe("3:2026-06-10T00:00:00.000Z");
    expect(atCutover.entries).toEqual(grown);
    expect(atCutover.epochMs).toBe(1_100_000);
  });

  it("activates fresh immediately when an active observation is shortened instead of keeping the old duration until cutover", async () => {
    wireRadioScheduleStore();

    const initial = [TRACK_A, TRACK_B];
    const initialAnchor = await getRadioScheduleAnchor(initial, 1_000_000);
    expect(initialAnchor.epochMs).toBe(1_000_000);

    const shortenedA: RadioScheduleEntry = {
      ...TRACK_A,
      observationDurationMs: 30_000,
      observationGeneratedAt: "2026-06-11T00:00:00.000Z",
    };
    const shortened = [shortenedA, TRACK_B];

    const anchor = await getRadioScheduleAnchor(shortened, 1_045_000);
    expect(anchor.epochMs).toBe(1_045_000);
    expect(anchor.cutoverEpochMs).toBeUndefined();
    expect(anchor.entries).toEqual(shortened);
    expect(anchor.version).toBe("2:2026-06-11T00:00:00.000Z");
  });

  async function openInMemoryRadioDb() {
    const db = createClient({ concurrency: LOCAL_DB_CONCURRENCY, url: ":memory:" });
    await db.execute(`create table findings (
      track_id text primary key,
      log_id text,
      added_at text not null,
      video_squared_at text,
      observation_audio_url text,
      observation_duration_ms integer,
      observation_generated_at text
    )`);
    await db.execute(`create table radio_schedule (
      service text primary key,
      epoch_ms integer not null,
      generated_at text not null,
      version text not null
    )`);
    execute.mockReset();
    execute.mockImplementation((query: InStatement) => db.execute(query));
    return db;
  }

  type SeedFinding = readonly [
    trackId: string,
    logId: string,
    addedAt: string,
    durationMs: number,
    generatedAt: string,
  ];

  const SQLITE_SEED_FINDINGS: readonly SeedFinding[] = [
    ["track-a", "001.1.1A", "2026-06-01T00:00:00.000Z", 50_000, "2026-06-08T00:00:00.000Z"],
    ["track-b", "002.1.1B", "2026-06-02T00:00:00.000Z", 50_000, "2026-06-09T00:00:00.000Z"],
    ["track-c", "003.1.1C", "2026-06-03T00:00:00.000Z", 25_000, "2026-06-10T00:00:00.000Z"],
    ["track-d", "004.1.1D", "2026-06-04T00:00:00.000Z", 30_000, "2026-06-10T00:00:00.000Z"],
  ];

  async function seedRadioFindings(
    db: Awaited<ReturnType<typeof openInMemoryRadioDb>>,
    rows: readonly SeedFinding[],
  ) {
    for (const [trackId, logId, addedAt, durationMs, generatedAt] of rows) {
      await db.execute({
        args: [
          trackId,
          logId,
          addedAt,
          addedAt,
          `https://found.fluncle.com/${logId}/observation.mp3`,
          durationMs,
          generatedAt,
        ],
        sql: `insert into findings (
          track_id, log_id, added_at, video_squared_at,
          observation_audio_url, observation_duration_ms, observation_generated_at
        ) values (?, ?, ?, ?, ?, ?, ?)`,
      });
    }
  }

  it("preserves playhead in SQLite when a re-render only advances a track observation timestamp", async () => {
    const db = await openInMemoryRadioDb();

    try {
      await seedRadioFindings(db, SQLITE_SEED_FINDINGS);

      const initialEntries = await getRadioEligibleTracks();
      const initialAnchor = await getRadioScheduleAnchor(initialEntries, 1_000_000);
      expect(initialAnchor.epochMs).toBe(1_000_000);
      expect(initialAnchor.version).toBe("4:2026-06-10T00:00:00.000Z");

      const beforeRerenderSlot = resolveRadioSlot(
        initialAnchor.entries ?? initialEntries,
        initialAnchor.epochMs,
        1_075_000,
      );
      expect(beforeRerenderSlot?.current.trackId).toBe("track-b");
      expect(beforeRerenderSlot?.offsetMs).toBe(25_000);

      await db.execute({
        args: ["2026-06-12T00:00:00.000Z", "track-d"],
        sql: `update findings set observation_generated_at = ? where track_id = ?`,
      });

      const updatedEntries = await getRadioEligibleTracks();
      const updatedAnchor = await getRadioScheduleAnchor(updatedEntries, 1_075_000);
      expect(updatedAnchor.epochMs).toBe(1_000_000);
      expect(updatedAnchor.cutoverEpochMs).toBeUndefined();
      expect(updatedAnchor.version).toBe("4:2026-06-12T00:00:00.000Z");
      expect(
        updatedAnchor.entries?.find((entry) => entry.trackId === "track-d")?.observationGeneratedAt,
      ).toBe("2026-06-12T00:00:00.000Z");

      const afterRerenderSlot = resolveRadioSlot(
        updatedAnchor.entries ?? updatedEntries,
        updatedAnchor.epochMs,
        1_075_000,
      );
      expect(afterRerenderSlot?.current.trackId).toBe("track-b");
      expect(afterRerenderSlot?.offsetMs).toBe(25_000);

      const persisted = await db.execute(
        `select epoch_ms, version from radio_schedule where service = 'radio'`,
      );
      expect(persisted.rows[0]?.epoch_ms).toBe(1_000_000);
      expect(persisted.rows[0]?.version).toEqual(
        expect.stringContaining("4:2026-06-12T00:00:00.000Z"),
      );
    } finally {
      db.close();
    }
  });

  it("keeps the newer snapshot in SQLite when a stale catalogue read arrives after it commits", async () => {
    const db = await openInMemoryRadioDb();

    try {
      await seedRadioFindings(db, SQLITE_SEED_FINDINGS);

      const initialEntries = await getRadioEligibleTracks();
      await getRadioScheduleAnchor(initialEntries, 1_000_000);

      const staleCatalogueRead = await getRadioEligibleTracks();

      await db.execute({
        args: ["2026-06-12T00:00:00.000Z", "track-d"],
        sql: `update findings set observation_generated_at = ? where track_id = ?`,
      });

      const freshEntries = await getRadioEligibleTracks();
      const freshAnchor = await getRadioScheduleAnchor(freshEntries, 1_075_000);
      expect(freshAnchor.epochMs).toBe(1_000_000);
      expect(freshAnchor.version).toBe("4:2026-06-12T00:00:00.000Z");

      const staleAnchor = await getRadioScheduleAnchor(staleCatalogueRead, 1_075_500);
      expect(staleAnchor.epochMs).toBe(1_000_000);
      expect(staleAnchor.version).toBe("4:2026-06-12T00:00:00.000Z");
      expect(
        staleAnchor.entries?.find((entry) => entry.trackId === "track-d")?.observationGeneratedAt,
      ).toBe("2026-06-12T00:00:00.000Z");

      const slotAfterStale = resolveRadioSlot(
        staleAnchor.entries ?? staleCatalogueRead,
        staleAnchor.epochMs,
        1_075_500,
      );
      expect(slotAfterStale?.current.trackId).toBe("track-b");
      expect(slotAfterStale?.offsetMs).toBe(25_500);

      const persisted = await db.execute(
        `select epoch_ms, version from radio_schedule where service = 'radio'`,
      );
      expect(persisted.rows[0]?.epoch_ms).toBe(1_000_000);
      expect(persisted.rows[0]?.version).toEqual(
        expect.stringContaining("4:2026-06-12T00:00:00.000Z"),
      );
    } finally {
      db.close();
    }
  });

  it("rejects a delayed cutover write in SQLite whose stored version lost the race to a re-render", async () => {
    const db = await openInMemoryRadioDb();
    let armScheduleWriteGate = false;
    let markScheduleWriteHeld = () => {};
    const scheduleWriteHeld = new Promise<void>((resolve) => {
      markScheduleWriteHeld = resolve;
    });
    let releaseScheduleWrite = () => {};
    const scheduleWriteReleased = new Promise<void>((resolve) => {
      releaseScheduleWrite = resolve;
    });
    execute.mockImplementation(async (query: InStatement) => {
      if (
        armScheduleWriteGate &&
        typeof query !== "string" &&
        query.sql.includes("insert into radio_schedule")
      ) {
        armScheduleWriteGate = false;
        markScheduleWriteHeld();
        await scheduleWriteReleased;
      }
      return db.execute(query);
    });

    try {
      await seedRadioFindings(db, SQLITE_SEED_FINDINGS);
      await getRadioScheduleAnchor(await getRadioEligibleTracks(), 1_000_000);

      await seedRadioFindings(db, [
        ["track-e", "005.1.1E", "2026-06-05T00:00:00.000Z", 25_000, "2026-06-10T00:00:00.000Z"],
      ]);
      const grownEntries = await getRadioEligibleTracks();
      const grownAnchor = await getRadioScheduleAnchor(grownEntries, 1_075_000);
      expect(grownAnchor.epochMs).toBe(1_000_000);
      expect(grownAnchor.cutoverEpochMs).toBe(1_155_000);

      armScheduleWriteGate = true;
      const delayedCutover = getRadioScheduleAnchor(grownEntries, 1_156_000);
      await scheduleWriteHeld;

      await db.execute({
        args: [40_000, "2026-06-12T00:00:00.000Z", "track-d"],
        sql: `update findings set observation_duration_ms = ?, observation_generated_at = ? where track_id = ?`,
      });
      const rerenderedEntries = await getRadioEligibleTracks();
      const rerenderAnchor = await getRadioScheduleAnchor(rerenderedEntries, 1_157_000);
      expect(rerenderAnchor.epochMs).toBe(1_157_000);
      expect(rerenderAnchor.version).toBe("5:2026-06-12T00:00:00.000Z");

      releaseScheduleWrite();
      const delayedAnchor = await delayedCutover;
      expect(delayedAnchor.epochMs).toBe(1_157_000);
      expect(delayedAnchor.version).toBe("5:2026-06-12T00:00:00.000Z");
      expect(delayedAnchor.cutoverEpochMs).toBeUndefined();
      expect(delayedAnchor.entries).toEqual(rerenderedEntries);

      const persisted = await db.execute(
        `select epoch_ms, version from radio_schedule where service = 'radio'`,
      );
      expect(persisted.rows[0]?.epoch_ms).toBe(1_157_000);
      expect(persisted.rows[0]?.version).toEqual(
        expect.stringContaining("5:2026-06-12T00:00:00.000Z"),
      );
    } finally {
      db.close();
    }
  });
});
