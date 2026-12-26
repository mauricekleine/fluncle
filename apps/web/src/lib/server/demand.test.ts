import { type Client, type InStatement, type ResultSet } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ db: undefined as Client | undefined }));

vi.mock("./db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db")>();

  return { ...actual, getDb: async () => holder.db };
});

import { createIntegrationDb, markSeedWork } from "./integration-db";
import {
  classifySocialReferrer,
  extractEntityPath,
  readSocialReferrers,
  recordDemand,
  summarizeDemand,
  summarizeReferrers,
  TRACKS_SCORED_SQL,
  trackScoreChangesStatement,
} from "./demand";
import { setCatalogueCapturePaused } from "./capture-budget";
import { listTrackWork } from "./track-work";

const NOW = new Date("2026-07-17T12:00:00.000Z");
const API_KEY = "sa-test-key";

let db: Client;

function planDetails(plan: ResultSet): string {
  return plan.rows.map((row) => (typeof row.detail === "string" ? row.detail : "")).join(" | ");
}

async function seedArtist(id: string, slug: string, mbid: null | string): Promise<void> {
  await db.execute({
    args: [id, `Artist ${id}`, slug, mbid],
    sql: `insert into artists (id, name, slug, mbid, created_at, updated_at) values (?, ?, ?, ?, 'x', 'x')`,
  });
}

async function seedLabel(id: string, slug: string): Promise<void> {
  await db.execute({
    args: [id, `Label ${id}`, slug],
    sql: `insert into labels (id, name, slug, created_at, updated_at) values (?, ?, ?, 'x', 'x')`,
  });
}

async function seedTrack(options: {
  artistIds?: string[];
  capturePriority?: number;
  labelId?: null | string;
  trackId: string;
}): Promise<void> {
  await db.execute({
    args: [
      options.trackId,
      `Title ${options.trackId}`,
      JSON.stringify(["Someone"]),
      options.labelId ?? null,
      options.capturePriority ?? null,
    ],
    sql: `insert into tracks
            (track_id, title, artists_json, label_id, capture_priority, duration_ms)
          values (?, ?, ?, ?, ?, 210000)`,
  });

  for (const [index, artistId] of (options.artistIds ?? []).entries()) {
    await db.execute({
      args: [options.trackId, artistId, index + 1],
      sql: `insert into track_artists (track_id, artist_id, position) values (?, ?, ?)`,
    });
  }
  await markSeedWork(db, "track", options.trackId);
}

async function seedFrontier(options: {
  externalId: string;
  hop: number;
  id: string;
  kind: "artist" | "label" | "release";
  labelSlug?: null | string;
  state?: "done" | "pending";
}): Promise<void> {
  await db.execute({
    args: [
      options.id,
      options.kind,
      options.externalId,
      options.hop,
      options.labelSlug ?? null,
      options.state ?? "pending",

      `2026-07-01T00:00:0${options.id.length % 10}.000Z`,
    ],
    sql: `insert into crawl_frontier
            (id, kind, source, external_id, hop, label_slug, state, created_at, updated_at)
          values (?, ?, 'musicbrainz', ?, ?, ?, ?, ?, 'x')`,
  });
}

function saFetch(pages: { pageviews?: number; value: string }[]): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ pages }), { status: 200 })) as unknown as typeof fetch;
}

async function demandScore(trackId: string): Promise<null | number> {
  const row = (
    await db.execute({ args: [trackId], sql: `select demand_score from tracks where track_id = ?` })
  ).rows[0] as { demand_score: null | number } | undefined;

  return row?.demand_score ?? null;
}

async function demandRank(id: string): Promise<number> {
  const row = (
    await db.execute({ args: [id], sql: `select demand_rank from crawl_frontier where id = ?` })
  ).rows[0] as { demand_rank: number } | undefined;

  return Number(row?.demand_rank);
}

async function clearRepairs(): Promise<void> {
  await db.execute("delete from due_work where state = 'repair'");
  await db.execute("delete from crawl_projection_repairs");
}

async function repairedTracks(): Promise<unknown[]> {
  const result = await db.execute(
    "select subject_id from due_work where state = 'repair' and subject_type = 'track' order by 1",
  );

  return result.rows.map((row) => row.subject_id);
}

async function repairedCrawlSources(): Promise<unknown[]> {
  const result = await db.execute(
    "select source_type || ':' || source_id as source from crawl_projection_repairs order by 1",
  );

  return result.rows.map((row) => row.source);
}

beforeEach(async () => {
  db = await createIntegrationDb();
  holder.db = db;
  process.env.SIMPLE_ANALYTICS_API_KEY = API_KEY;
});

afterEach(() => {
  delete process.env.SIMPLE_ANALYTICS_API_KEY;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("path extraction", () => {
  it("keeps only bare /artist/<slug> and /label/<slug>, dropping everything else", () => {
    expect(extractEntityPath("/artist/camo-and-krooked")).toEqual({
      kind: "artist",
      slug: "camo-and-krooked",
    });
    expect(extractEntityPath("/label/critical-music")).toEqual({
      kind: "label",
      slug: "critical-music",
    });

    expect(extractEntityPath("/artist/noisia?ref=x")).toEqual({ kind: "artist", slug: "noisia" });

    expect(extractEntityPath("/admin/catalogue")).toBeUndefined();
    expect(extractEntityPath("/artist/x/releases")).toBeUndefined();
    expect(extractEntityPath("/log/200.7.abc")).toBeUndefined();
    expect(extractEntityPath("/")).toBeUndefined();
  });

  it("sums pageviews per slug and splits artist vs label", () => {
    const { artists, labels } = summarizeDemand([
      { pageviews: 10, value: "/artist/a" },
      { pageviews: 5, value: "/artist/a" },
      { pageviews: 8, value: "/label/l" },
      { pageviews: 99, value: "/admin/x" },
    ]);

    expect(artists.get("a")).toBe(15);
    expect(labels.get("l")).toBe(8);
    expect(artists.size).toBe(1);
  });
});

describe("recordDemand — the rewrite", () => {
  it("scores tracks by their demanded entities, skips unknown slugs, and sums across entities", async () => {
    await seedArtist("art_a", "artist-a", "mb_a");
    await seedLabel("lab_l", "label-l");

    await seedTrack({ artistIds: ["art_a"], trackId: "t1" });
    await seedTrack({ labelId: "lab_l", trackId: "t2" });
    await seedTrack({ artistIds: ["art_a"], labelId: "lab_l", trackId: "t3" });
    await seedTrack({ trackId: "t4" });

    const summary = await recordDemand({
      fetchImpl: saFetch([
        { pageviews: 10, value: "/artist/artist-a" },
        { pageviews: 4, value: "/label/label-l" },
        { pageviews: 999, value: "/artist/nobody" },
        { pageviews: 500, value: "/admin/catalogue" },
      ]),
      now: NOW,
    });

    expect(summary.configured).toBe(true);
    expect(summary.demandedArtists).toBe(1);
    expect(summary.demandedLabels).toBe(1);
    expect(summary.unknownSlugs).toBe(1);
    expect(summary.tracksScored).toBe(3);
    expect(summary.window).toEqual({ end: "2026-07-17", start: "2026-06-17" });

    expect(await demandScore("t1")).toBe(10);
    expect(await demandScore("t2")).toBe(4);
    expect(await demandScore("t3")).toBe(14);
    expect(await demandScore("t4")).toBeNull();
  });

  it("counts tracksScored from the stored scores, so an orphaned credit edge is not a scored track", async () => {
    await seedArtist("art_a", "artist-a", null);
    await seedTrack({ artistIds: ["art_a"], trackId: "t1" });
    await db.execute("pragma foreign_keys = off");
    await db.execute({
      args: ["t_orphan", "art_a"],
      sql: `insert into track_artists (track_id, artist_id, position) values (?, ?, 2)`,
    });
    await db.execute("pragma foreign_keys = on");

    const summary = await recordDemand({
      fetchImpl: saFetch([{ pageviews: 10, value: "/artist/artist-a" }]),
      now: NOW,
    });

    expect(summary.tracksScored).toBe(1);
  });

  it("reads the scored count off the partial demand-score index alone", async () => {
    const plan = await db.execute(`explain query plan ${TRACKS_SCORED_SQL}`);
    const detail = planDetails(plan);

    expect(detail).toContain("tracks_demand_score_idx");
    expect(detail).not.toMatch(/track_artists|labels/);
  });

  it("is idempotent: a second run CLEARS the prior scores then re-sets", async () => {
    await seedArtist("art_a", "artist-a", null);
    await seedTrack({ artistIds: ["art_a"], trackId: "t1" });

    await recordDemand({
      fetchImpl: saFetch([{ pageviews: 10, value: "/artist/artist-a" }]),
      now: NOW,
    });
    expect(await demandScore("t1")).toBe(10);

    await recordDemand({
      fetchImpl: saFetch([{ pageviews: 3, value: "/label/nobody" }]),
      now: NOW,
    });
    expect(await demandScore("t1")).toBeNull();
  });

  it("scores a vetoed row but the capture queue still excludes it, and demand only reorders within a tier", async () => {
    await seedArtist("art_a", "artist-a", null);

    await seedTrack({ artistIds: ["art_a"], capturePriority: -1, trackId: "t_veto" });

    await seedTrack({ artistIds: ["art_a"], capturePriority: 3, trackId: "t_hi" });
    await seedTrack({ capturePriority: 3, trackId: "t_lo" });

    await recordDemand({
      fetchImpl: saFetch([{ pageviews: 10, value: "/artist/artist-a" }]),
      now: NOW,
    });

    expect(await demandScore("t_veto")).toBe(10);
    expect(await demandScore("t_hi")).toBe(10);
    expect(await demandScore("t_lo")).toBeNull();

    await setCatalogueCapturePaused(false);
    const queue = await listTrackWork({ kind: "capture", scope: "catalogue" });
    const ids = queue.map((item) => item.trackId);

    expect(ids).not.toContain("t_veto");

    expect(ids.indexOf("t_hi")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("t_hi")).toBeLessThan(ids.indexOf("t_lo"));
  });

  it("promotes only PENDING frontier nodes of demanded entities, within a hop", async () => {
    await seedArtist("art_a", "artist-a", "mb_artist_a");
    await seedLabel("lab_l", "label-l");

    await seedFrontier({
      externalId: "rel1",
      hop: 1,
      id: "n_label",
      kind: "release",
      labelSlug: "label-l",
    });

    await seedFrontier({
      externalId: "mb_artist_a",
      hop: 1,
      id: "musicbrainz:artist:mb_artist_a",
      kind: "artist",
    });
    await seedFrontier({
      externalId: "rel2",
      hop: 1,
      id: "n_other",
      kind: "release",
      labelSlug: "other",
    });

    await seedFrontier({
      externalId: "rel0",
      hop: 0,
      id: "n_done",
      kind: "release",
      labelSlug: "label-l",
      state: "done",
    });

    const summary = await recordDemand({
      fetchImpl: saFetch([
        { pageviews: 6, value: "/label/label-l" },
        { pageviews: 9, value: "/artist/artist-a" },
      ]),
      now: NOW,
    });

    expect(await demandRank("n_label")).toBe(0);
    expect(await demandRank("musicbrainz:artist:mb_artist_a")).toBe(0);
    expect(await demandRank("n_other")).toBe(1);
    expect(await demandRank("n_done")).toBe(1);
    expect(summary.frontierPromoted).toBe(2);

    await clearRepairs();
    const empty = await recordDemand({ fetchImpl: saFetch([]), now: NOW });
    expect(empty.frontierPromoted).toBe(0);
    expect(await demandRank("n_label")).toBe(1);
    expect(await demandRank("musicbrainz:artist:mb_artist_a")).toBe(1);
    expect(await repairedCrawlSources()).toEqual(["artist:mb_artist_a", "label:label-l"]);
  });

  const artistSeek = "sqlite_autoindex_crawl_frontier_1 (id=?)";
  const labelSeek = "crawl_frontier_label_idx (label_slug=?)";

  it.each([
    { paths: ["/artist/a", "/label/l"], seeks: [artistSeek, labelSeek] },
    { paths: ["/artist/a"], seeks: [artistSeek] },
    { paths: ["/label/l"], seeks: [labelSeek] },
  ])("seeks promotion candidates by entity for $paths", async ({ paths, seeks }) => {
    await seedArtist("art_a", "a", "mb_a");
    await seedLabel("lab_l", "l");
    const execute = vi.spyOn(db, "execute");
    await recordDemand({
      fetchImpl: saFetch(paths.map((value) => ({ pageviews: 1, value }))),
      now: NOW,
    });

    const reads: InStatement[] = execute.mock.calls.map(([statement]) => statement);
    const promotion = reads.find(
      (read) => typeof read !== "string" && read.sql.includes("demand_rank <> 0"),
    );
    if (!promotion || typeof promotion === "string") {
      throw new Error("Missing frontier promotion read");
    }
    const plan = await db.execute({ ...promotion, sql: `explain query plan ${promotion.sql}` });
    const details = planDetails(plan);

    expect(details).not.toMatch(/SCAN crawl_frontier|crawl_frontier_pick_idx/);
    for (const seek of seeks) {
      expect(details).toContain(seek);
    }
  });

  it("no key = a clean no-op: the demand columns are left untouched", async () => {
    delete process.env.SIMPLE_ANALYTICS_API_KEY;

    await seedArtist("art_a", "artist-a", null);
    await seedTrack({ artistIds: ["art_a"], trackId: "t1" });

    await db.execute({
      args: [],
      sql: `update tracks set demand_score = 42 where track_id = 't1'`,
    });

    const summary = await recordDemand({ fetchImpl: saFetch([]), now: NOW });

    expect(summary.configured).toBe(false);
    expect(summary.tracksScored).toBe(0);
    expect(await demandScore("t1")).toBe(42);
  });

  it("adds every demanded artist credit", async () => {
    await seedArtist("art_a", "artist-a", null);
    await seedArtist("art_b", "artist-b", null);
    await seedTrack({ artistIds: ["art_a", "art_b"], trackId: "t1" });

    await recordDemand({
      fetchImpl: saFetch([
        { pageviews: 5, value: "/artist/artist-a" },
        { pageviews: 7, value: "/artist/artist-b" },
      ]),
      now: NOW,
    });

    expect(await demandScore("t1")).toBe(12);
  });

  it("writes and marks nothing when demand is unchanged", async () => {
    await seedArtist("art_a", "artist-a", "mb_artist_a");
    await seedLabel("lab_l", "label-l");
    await seedTrack({ artistIds: ["art_a"], labelId: "lab_l", trackId: "t1" });
    await seedFrontier({
      externalId: "rel1",
      hop: 1,
      id: "n_label",
      kind: "release",
      labelSlug: "label-l",
    });
    await seedFrontier({
      externalId: "mb_artist_a",
      hop: 1,
      id: "musicbrainz:artist:mb_artist_a",
      kind: "artist",
    });
    const options = {
      fetchImpl: saFetch([
        { pageviews: 6, value: "/label/label-l" },
        { pageviews: 9, value: "/artist/artist-a" },
      ]),
      now: NOW,
    };
    await clearRepairs();
    const first = await recordDemand(options);

    expect(await repairedTracks()).toEqual(["t1"]);
    expect(await repairedCrawlSources()).toEqual(["artist:mb_artist_a", "label:label-l"]);

    await clearRepairs();
    const batch = vi.spyOn(db, "batch");
    const second = await recordDemand(options);

    expect(batch).not.toHaveBeenCalled();
    expect(second).toEqual(first);
    expect(second).toMatchObject({ frontierPromoted: 2, tracksScored: 1 });
    expect(await repairedTracks()).toEqual([]);
    expect(await repairedCrawlSources()).toEqual([]);
  });

  it("marks only the tracks and frontier sources whose demand changed", async () => {
    await seedArtist("art_a", "artist-a", null);
    await seedLabel("lab_l", "label-l");
    await seedLabel("lab_m", "label-m");
    await seedTrack({ artistIds: ["art_a"], trackId: "t_same" });
    await seedTrack({ labelId: "lab_l", trackId: "t_dropped" });
    await seedTrack({ labelId: "lab_m", trackId: "t_added" });
    for (const slug of ["label-l", "label-m"]) {
      await seedFrontier({
        externalId: `rel-${slug}`,
        hop: 1,
        id: `n_${slug}`,
        kind: "release",
        labelSlug: slug,
      });
    }
    await recordDemand({
      fetchImpl: saFetch([
        { pageviews: 2, value: "/artist/artist-a" },
        { pageviews: 3, value: "/label/label-l" },
      ]),
      now: NOW,
    });
    await seedFrontier({
      externalId: "mb_old",
      hop: 1,
      id: "n_done_artist",
      kind: "artist",
      state: "done",
    });
    await db.execute("update crawl_frontier set demand_rank = 0 where id = 'n_done_artist'");
    await clearRepairs();

    await recordDemand({
      fetchImpl: saFetch([
        { pageviews: 2, value: "/artist/artist-a" },
        { pageviews: 4, value: "/label/label-m" },
      ]),
      now: NOW,
    });

    expect(await demandScore("t_same")).toBe(2);
    expect(await demandScore("t_dropped")).toBeNull();
    expect(await demandScore("t_added")).toBe(4);
    expect(await repairedTracks()).toEqual(["t_added", "t_dropped"]);
    expect(await demandRank("n_label-l")).toBe(1);
    expect(await demandRank("n_label-m")).toBe(0);
    expect(await demandRank("n_done_artist")).toBe(1);
    expect(await repairedCrawlSources()).toEqual([
      "artist:mb_old",
      "label:label-l",
      "label:label-m",
    ]);
  });

  it("splits a large change into several write batches and finishes after a failed one", async () => {
    await seedLabel("lab_l", "label-l");
    await db.execute(`with recursive n(i) as (select 1 union all select i + 1 from n where i < 600)
      insert into tracks (track_id, title, artists_json, label_id, duration_ms)
      select 'bulk_' || i, 'Title', '["Someone"]', 'lab_l', 210000 from n`);
    const options = {
      fetchImpl: saFetch([{ pageviews: 6, value: "/label/label-l" }]),
      now: NOW,
    };
    const realBatch = db.batch.bind(db);
    const batch = vi
      .spyOn(db, "batch")
      .mockImplementationOnce(realBatch)
      .mockRejectedValueOnce(new Error("write lost"));

    await expect(recordDemand(options)).rejects.toThrow("write lost");
    expect((await db.execute(TRACKS_SCORED_SQL)).rows[0]?.n).toBe(250);
    expect(await repairedTracks()).toHaveLength(250);

    batch.mockClear();
    expect(await recordDemand(options)).toMatchObject({ tracksScored: 600 });
    expect(batch).toHaveBeenCalledTimes(2);
    expect(await repairedTracks()).toHaveLength(600);
  });

  it("finds changed scores without scanning tracks or credits", async () => {
    const statement = trackScoreChangesStatement(
      new Map([
        ["art_a", 5],
        ["art_b", 7],
      ]),
      new Map([["label-l", 3]]),
    );
    const plan = await db.execute({
      args: statement.args,
      sql: `explain query plan ${statement.sql}`,
    });
    const details = planDetails(plan);

    expect(details).not.toMatch(/SCAN (tracks|track_artists|labels)\b/);
    expect(details).toContain("SEARCH track_artists USING INDEX track_artists_artist_id_idx");
    expect(details).toContain("SEARCH tracks USING INDEX tracks_demand_score_idx");
  });
});

function saReferrersFetch(referrers: { pageviews?: number; value: string }[]): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ referrers }), { status: 200 })) as unknown as typeof fetch;
}

describe("classifySocialReferrer", () => {
  it("maps a known social host (incl. short-link + subdomain) to its platform", () => {
    expect(classifySocialReferrer("t.co")).toBe("x");
    expect(classifySocialReferrer("www.tiktok.com")).toBe("tiktok");
    expect(classifySocialReferrer("l.instagram.com")).toBe("instagram");
    expect(classifySocialReferrer("youtu.be")).toBe("youtube");
  });

  it("returns undefined for a non-social referrer", () => {
    expect(classifySocialReferrer("google.com")).toBeUndefined();
    expect(classifySocialReferrer("")).toBeUndefined();
  });
});

describe("summarizeReferrers", () => {
  it("folds several hosts of one platform together and drops non-social + zero rows, highest-first", () => {
    const arrivals = summarizeReferrers([
      { pageviews: 10, value: "t.co" },
      { pageviews: 5, value: "twitter.com" },
      { pageviews: 40, value: "www.tiktok.com" },
      { pageviews: 100, value: "google.com" },
      { pageviews: 0, value: "youtube.com" },
    ]);

    expect(arrivals).toEqual([
      { pageviews: 40, platform: "tiktok" },
      { pageviews: 15, platform: "x" },
    ]);
  });
});

describe("readSocialReferrers", () => {
  it("returns per-platform arrivals + the total from the SA referrers read", async () => {
    const result = await readSocialReferrers({
      fetchImpl: saReferrersFetch([
        { pageviews: 30, value: "www.tiktok.com" },
        { pageviews: 12, value: "t.co" },
      ]),
      now: NOW,
    });

    expect(result.configured).toBe(true);
    expect(result.total).toBe(42);
    expect(result.arrivals).toEqual([
      { pageviews: 30, platform: "tiktok" },
      { pageviews: 12, platform: "x" },
    ]);
  });

  it("is a clean no-op with no key (never a wrong signal)", async () => {
    delete process.env.SIMPLE_ANALYTICS_API_KEY;

    const result = await readSocialReferrers({ fetchImpl: saReferrersFetch([]), now: NOW });

    expect(result.configured).toBe(false);
    expect(result.total).toBe(0);
    expect(result.arrivals).toEqual([]);
  });
});

describe("Simple Analytics page filtering", () => {
  it("reserves the pages limit for artist and label demand while keeping referrals site-wide", async () => {
    const requests: URL[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push(url);

      return Response.json({ [url.searchParams.get("fields") ?? ""]: [] });
    }) as typeof fetch;

    await recordDemand({ fetchImpl, now: NOW });
    await readSocialReferrers({ fetchImpl, now: NOW });

    expect(
      requests.map((url) => ({
        field: url.searchParams.get("fields"),
        limit: url.searchParams.get("limit"),
        pages: url.searchParams.get("pages"),
      })),
    ).toEqual([
      { field: "pages", limit: "1000", pages: "/artist/*,/label/*" },
      { field: "referrers", limit: "1000", pages: null },
    ]);
  });
});

describe("Simple Analytics request deadlines and diagnostics", () => {
  const operations = [
    { field: "pages", operation: "read", read: recordDemand },
    { field: "referrers", operation: "referrers read", read: readSocialReferrers },
  ];

  for (const { field, operation, read } of operations) {
    it.each(["headers", "body", "error body"])(
      `${field} aborts slow %s before the deadline`,
      async (phase) => {
        vi.useFakeTimers();
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
        const delay = <T>(value: T) =>
          new Promise<T>((resolve) => setTimeout(() => resolve(value), 20_001));
        const response = {
          json: () =>
            phase === "body" ? delay({ [field]: [] }) : Promise.resolve({ [field]: [] }),
          ok: phase !== "error body",
          status: 403,
          text: () => delay("denied"),
        };
        const fetchImpl = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) =>
          phase === "headers" ? delay(response) : Promise.resolve(response),
        );
        const result = read({ fetchImpl: fetchImpl as unknown as typeof fetch, now: NOW }).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );

        await vi.advanceTimersByTimeAsync(20_001);

        expect(await result).toEqual({
          error: expect.objectContaining({
            _tag: "DemandTimeout",
            message: `Simple Analytics ${operation} timed out`,
          }),
        });
        expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('"failure":"DemandTimeout"'));
      },
    );

    it.each([
      { failure: "DemandUnreachable", response: () => Promise.reject(new Error("offline")) },
      {
        failure: "DemandHttpFailed",
        response: () => Promise.resolve(new Response("denied", { status: 403 })),
      },
      {
        failure: "DemandParseFailed",
        response: () => Promise.resolve(new Response("invalid JSON")),
      },
    ])(
      `${field} logs $failure and rejects before writing demand`,
      async ({ failure, response }) => {
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
        const result = read({ fetchImpl: response as unknown as typeof fetch, now: NOW });

        await expect(result).rejects.toMatchObject({ _tag: failure });
        expect(warning).toHaveBeenCalledWith(expect.stringContaining(`"failure":"${failure}"`));
        if (failure === "DemandHttpFailed") {
          await expect(result).rejects.toThrow(
            `Simple Analytics ${operation} failed (403): denied`,
          );
        }
      },
    );
  }
});
