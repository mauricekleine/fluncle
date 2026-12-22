import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execute = vi.hoisted(() => vi.fn());

vi.mock("./db", () => ({
  getDb: async () => ({ execute }),
  typedRow: <T extends object>(rows: T[]) => rows[0],
  typedRows: <T extends object>(rows: T[]) => rows,
}));

import { ENRICH_STALE_PROCESSING_MS, FINDINGS_FROM, listTracks } from "./tracks";

type StoredTrack = {
  added_at: string;
  enrichment_status: string;
  log_id: string | null;
  track_id: string;
  updated_at: string | null;
};

const NOW = Date.parse("2026-06-20T12:00:00.000Z");

const archive: StoredTrack[] = [
  {
    added_at: "2026-06-01T00:00:00.000Z",
    enrichment_status: "pending",
    log_id: "001.1.1A",
    track_id: "t-pending",
    updated_at: null,
  },
  {
    added_at: "2026-06-02T00:00:00.000Z",
    enrichment_status: "failed",
    log_id: "002.1.1A",
    track_id: "t-failed",
    updated_at: "2026-06-02T00:10:00.000Z",
  },
  {
    added_at: "2026-06-03T00:00:00.000Z",
    enrichment_status: "done",
    log_id: "003.1.1A",
    track_id: "t-done",
    updated_at: "2026-06-03T00:10:00.000Z",
  },
  {
    added_at: "2026-06-04T00:00:00.000Z",
    enrichment_status: "processing",
    log_id: "004.1.1A",

    track_id: "t-processing-fresh",
    updated_at: new Date(NOW - 60 * 1000).toISOString(),
  },
  {
    added_at: "2026-06-05T00:00:00.000Z",
    enrichment_status: "processing",

    log_id: "005.1.1A",
    track_id: "t-processing-stale",
    updated_at: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
  },
  {
    added_at: "2026-06-06T00:00:00.000Z",
    enrichment_status: "processing",

    log_id: "006.1.1A",
    track_id: "t-processing-null",
    updated_at: null,
  },
];

function fullRow(stored: StoredTrack) {
  return {
    ...stored,
    added_to_spotify: 0,
    album: null,
    album_image_url: null,
    artists_json: JSON.stringify(["Artist"]),
    bpm: null,
    duration_ms: 180000,
    features_json: null,
    isrc: null,
    key: null,
    label: null,
    note: null,
    observation_audio_url: null,
    observation_duration_ms: null,
    observation_generated_at: null,
    popularity: null,
    posted_to_telegram: 0,
    preview_url: null,
    release_date: null,
    spotify_url: `https://open.spotify.com/track/${stored.track_id}`,
    tiktok_url: null,
    title: "Title",
    video_grain: null,
    video_model: null,
    video_model_reasoning: null,
    video_palette: null,
    video_register: null,
    video_url: null,
    video_vehicle: null,
    youtube_url: null,
  };
}

function matchesQueue(t: StoredTrack, staleCutoffMs: number): boolean {
  if (t.enrichment_status === "pending" || t.enrichment_status === "failed") {
    return true;
  }

  if (t.enrichment_status === "processing") {
    return t.updated_at === null || Date.parse(t.updated_at) < staleCutoffMs;
  }

  return false;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  execute.mockReset();
  execute.mockImplementation(async (query: { args: unknown[]; sql: string }) => {
    const isCount = query.sql.includes("count(*)");

    const staleCutoff = Date.parse(String(query.args[0]));
    const matched = archive
      .filter((t) => matchesQueue(t, staleCutoff))
      .sort((a, b) =>
        a.added_at === b.added_at
          ? a.track_id.localeCompare(b.track_id)
          : a.added_at.localeCompare(b.added_at),
      );

    if (isCount) {
      return { rows: [{ total_count: matched.length }] };
    }

    const limit = Number(query.args.at(-1));
    return { rows: matched.slice(0, limit).map(fullRow) };
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('listTracks status: "queue" (the self-healing filter)', () => {
  it("binds the stale-processing cutoff as a parameter, never interpolated", async () => {
    await listTracks({ limit: 50, order: "desc", status: "queue" });

    const listCall = execute.mock.calls.find((c) =>
      (c[0] as { sql: string }).sql.includes(`from ${FINDINGS_FROM}`),
    )?.[0] as { args: unknown[]; sql: string };

    expect(listCall.sql).toContain("enrichment_status");
    expect(listCall.sql).toContain("processing");

    const expectedCutoff = new Date(NOW - ENRICH_STALE_PROCESSING_MS).toISOString();
    expect(listCall.args[0]).toBe(expectedCutoff);
    expect(listCall.sql).not.toContain(expectedCutoff);
  });
});

describe("listTracks hasContext / hasObservation filters (the observation queues)", () => {
  function lastListSql(): string {
    const listCall = execute.mock.calls.find((c) =>
      (c[0] as { sql: string }).sql.includes(`from ${FINDINGS_FROM}`),
    )?.[0] as { sql: string };

    return listCall.sql;
  }

  it("retryEmptyContext has no effect without hasContext=false", async () => {
    await listTracks({ limit: 50, retryEmptyContext: true });
    expect(lastListSql()).not.toContain("context_status");
  });

  it("hasContext=true filters `context_note is not null`", async () => {
    await listTracks({ hasContext: true, limit: 50 });
    expect(lastListSql()).toContain("context_note is not null");
  });

  it("hasObservation=true filters `observation_audio_url is not null`", async () => {
    await listTracks({ hasObservation: true, limit: 50 });
    expect(lastListSql()).toContain("observation_audio_url is not null");
  });

  it("omits both clauses when neither filter is passed", async () => {
    await listTracks({ limit: 50 });
    const sql = lastListSql();
    expect(sql).not.toContain("context_note");
    expect(sql).not.toContain("observation_audio_url is");
  });
});
