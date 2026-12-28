import { type Client, type InArgs, type InStatement, type ResultSet } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ db: undefined as Client | undefined }));

vi.mock("./db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db")>();

  return { ...actual, getDb: async () => holder.db };
});

import { clearPendingAnchorPaidReceipts, requeueAnchorStamps } from "./anchor";
import { rankCatalogue, refreshCatalogueRankStateCache } from "./catalogue";
import { initializeCrawlPhase, prepareCrawlPhase } from "./crawl";
import { repairCrawlDueNodes } from "./crawl-due-work";
import { decideReleaseHold } from "./crawl-plausibility";
import { recordDemand } from "./demand";
import {
  deleteDueWorkForSubjectsStatement,
  markDueWorkRepairStatement,
  markDueWorkSourceRepairsStatement,
  repairDueWorkChunk,
} from "./due-work";
import { fanOutDueWorkSourceRepairs } from "./due-work-source-repair";
import { createIntegrationDb, seedCatalogueTrack } from "./integration-db";
import { resolveRecordingMbids } from "./recording-mbids";
import { updateTrackDuplicateIsrcStatement } from "./track-duplicate-keys";

const NOW = "2026-09-27T00:00:00.000Z";
const IDS = Array.from({ length: 25 }, (_, index) => `id-${String(index).padStart(2, "0")}`);

type Captured = { args: InArgs; sql: string };

let db: Client;
let explain: (statement: InStatement) => Promise<ResultSet>;
let captured: Captured[];

function capture(statement: InStatement): void {
  captured.push(
    typeof statement === "string"
      ? { args: [], sql: statement }
      : { args: statement.args ?? [], sql: statement.sql },
  );
}

function recordStatements(): void {
  const execute = db.execute.bind(db);
  const batch = db.batch.bind(db);
  explain = execute;
  vi.spyOn(db, "execute").mockImplementation((statement: InStatement) => {
    capture(statement);
    return execute(statement);
  });
  vi.spyOn(db, "batch").mockImplementation((statements, mode) => {
    for (const statement of statements) {
      if (!Array.isArray(statement)) {
        capture(statement);
      }
    }
    return batch(statements, mode);
  });
}

async function plansFor(pattern: RegExp): Promise<string[]> {
  const matches = captured.filter((statement) => pattern.test(statement.sql));
  expect(matches.length, `no statement matched ${pattern}`).toBeGreaterThan(0);

  return Promise.all(
    matches.map(async (statement) => {
      const plan = await explain({
        args: statement.args,
        sql: `explain query plan ${statement.sql}`,
      });
      return plan.rows.map((row) => (typeof row.detail === "string" ? row.detail : "")).join(" | ");
    }),
  );
}

async function expectPlans(pattern: RegExp, seek: string, walk: RegExp): Promise<void> {
  for (const plan of await plansFor(pattern)) {
    expect(plan).toContain(seek);
    expect(plan).not.toMatch(walk);
  }
}

async function seedFrontier(
  kind: "artist" | "release",
  overrides: { demandRank?: number; note?: string; releaseLabelSlug?: string; state?: string } = {},
): Promise<void> {
  await db.batch(
    IDS.map((id) => ({
      args: [
        `musicbrainz:${kind}:${id}`,
        kind,
        id,
        overrides.releaseLabelSlug ?? null,
        overrides.state ?? "pending",
        overrides.note ?? null,
        overrides.demandRank ?? 1,
        NOW,
        NOW,
      ],
      sql: `insert into crawl_frontier
              (id, kind, source, external_id, hop, release_label_slug, state, note, demand_rank,
               created_at, updated_at)
            values (?, ?, 'musicbrainz', ?, 2, ?, ?, ?, ?, ?, ?)`,
    })),
    "write",
  );
}

beforeEach(async () => {
  db = await createIntegrationDb();
  captured = [];
  recordStatements();
  holder.db = db;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  db.close();
});

describe("a chunk of explicit keys seeks those keys", () => {
  it("clears converged source markers by primary key", async () => {
    await db.execute(
      markDueWorkSourceRepairsStatement(
        IDS.map((subjectId) => ({ subjectId, subjectType: "track" })),
        { producer: "fixture" },
      ),
    );
    const result = await fanOutDueWorkSourceRepairs(db, {
      limit: 25,
      subjectType: "track",
    });

    await expectPlans(
      /with marker\(.*delete from due_work/s,
      "sqlite_autoindex_due_work_1 (work_kind=? AND subject_type=? AND subject_id=?)",
      /due_work_repair_idx/,
    );
    const left = await db.execute(
      "select count(*) as n from due_work where work_kind = 'source-repair'",
    );
    expect(result.sourceMarkersCleared).toBeGreaterThan(1);
    expect(result.sourceMarkersDeferred).toBe(0);
    expect(left.rows[0]?.n).toBe(IDS.length - result.sourceMarkersCleared);
  });

  it("removes ineligible repair rows by primary key and keeps a replaced marker", async () => {
    const marker = (subjectId: string, sourceVersion: string) =>
      markDueWorkRepairStatement(
        { sourceVersion, subjectId, subjectType: "track", workKind: "fixture-kind" },
        { now: NOW },
      );
    await db.batch(
      IDS.map((id) => marker(id, "v1")),
      "write",
    );
    const result = await repairDueWorkChunk(
      db,
      {
        project: () => null,
        async projectMany(markers) {
          await db.execute(marker("id-00", "v2"));
          return markers.map(() => null);
        },
        subjectType: "track",
        workKind: "fixture-kind",
      },
      { limit: 25 },
    );

    expect(result).toMatchObject({ deferred: 1, repaired: 24 });
    await expectPlans(
      /with candidate.*delete from due_work/s,
      "sqlite_autoindex_due_work_1 (work_kind=? AND subject_type=? AND subject_id=?)",
      /due_work_repair_idx/,
    );
    const left = await db.execute("select subject_id, source_version from due_work");
    expect(left.rows.map((row) => [row.subject_id, row.source_version])).toEqual([["id-00", "v2"]]);
  });

  it("removes crawl repair rows whose node is gone by primary key", async () => {
    await db.batch(
      IDS.map((id) => ({
        args: [id, NOW, NOW, NOW],
        sql: `insert into crawl_due_work
                (node_id, node_kind, state, hop, demand_rank, created_at, storable_rank,
                 next_due_at, generation, source_version, updated_at, repair_entered_at)
              values (?, 'release', 'repair', 0, 1, ?, 0, null, 'live', 'v1', ?, ?)`,
      })),
      "write",
    );
    await repairCrawlDueNodes(db, { limit: 25 });

    await expectPlans(
      /with candidate.*delete from crawl_due_work/s,
      "sqlite_autoindex_crawl_due_work_1 (node_id=?)",
      /SEARCH crawl_due_work USING (COVERING )?INDEX crawl_due_work_repair_idx/,
    );
    const left = await db.execute("select count(*) as n from crawl_due_work");
    expect(left.rows[0]?.n).toBe(0);
  });

  it("deletes a subject's rows across every work kind and leaves other subjects", async () => {
    const rows = [
      ["alpha", "label", "gone"],
      ["retired-kind", "label", "gone"],
      ["alpha", "track", "gone"],
      ["alpha", "label", "kept"],
    ];
    await db.batch(
      rows.map((args) => ({
        args: [...args, NOW],
        sql: `insert into due_work
                (work_kind, subject_type, subject_id, state, sort_key, next_due_at,
                 source_version, generation, updated_at)
              values (?, ?, ?, 'ready', '', '', 'v', 'live', ?)`,
      })),
      "write",
    );
    await db.execute(deleteDueWorkForSubjectsStatement("label", ["gone", ...IDS]));

    await expectPlans(
      /delete from due_work/,
      "sqlite_autoindex_due_work_1 (work_kind=? AND subject_type=? AND subject_id=?)",
      /SCAN due_work/,
    );
    const left = await db.execute(
      "select work_kind, subject_type, subject_id from due_work order by subject_type, subject_id",
    );
    expect(left.rows.map((row) => [row.work_kind, row.subject_type, row.subject_id])).toEqual([
      ["alpha", "label", "kept"],
      ["alpha", "track", "gone"],
    ]);
  });

  it("requeues anchors by track id", async () => {
    await requeueAnchorStamps(IDS);
    await clearPendingAnchorPaidReceipts(IDS);

    await expectPlans(
      /track_id in \(/,
      "SEARCH tracks USING INDEX sqlite_autoindex_tracks_1 (track_id=?)",
      /tracks_anchor_order_idx|tracks_spotify_uri_idx/,
    );
  });

  it("strips recording prefixes by track id", async () => {
    await db.batch(
      IDS.map((id) => ({
        args: [`mb_${id}`, NOW],
        sql: `insert into due_work
                (work_kind, subject_type, subject_id, state, sort_key, next_due_at,
                 source_version, generation, updated_at)
              values ('mbid-prefix-strip', 'track', ?, 'ready', '', '', 'v', 'live', ?)`,
      })),
      "write",
    );
    for (const id of IDS) {
      await seedCatalogueTrack(db, { trackId: `mb_${id}` });
    }
    const result = await resolveRecordingMbids(1, false, undefined, 0);

    expect(result.prefixStripped).toBe(IDS.length);
    await expectPlans(
      /substr\(track_id, 1, 3\) = \?/,
      "sqlite_autoindex_tracks_1 (track_id=?)",
      /tracks_mb_recording_id_idx/,
    );
  });

  it("probes a release's recordings and credits from their own keys", async () => {
    await decideReleaseHold(db, {
      artistMbids: IDS,
      artistNames: ["Easy Listening Orchestra"],
      foundingDate: "2010",
      labelId: "label-one",
      recordings: IDS.map((recordingId) => ({ isrcs: [`ISRC${recordingId}`], recordingId })),
      releaseDate: "1969",
      releaseGroupMbid: null,
      releaseMbid: "release-one",
      releaseTitle: "Songs",
      trackCount: IDS.length,
    });

    await expectPlans(
      /where track_id in .* union all/s,
      "sqlite_autoindex_tracks_1 (track_id=?)",
      /tracks_label/,
    );
    await expectPlans(
      /from tracks where isrc in/,
      "SEARCH tracks USING INDEX tracks_isrc_idx (isrc=?)",
      /tracks_label/,
    );
    await expectPlans(
      /where artists\.mbid in/,
      "SEARCH artists USING INDEX artists_mbid_idx (mbid=?)",
      /labels_seed_state_name_idx/,
    );
  });

  it("promotes and re-arms frontier nodes by id", async () => {
    vi.stubEnv("SIMPLE_ANALYTICS_API_KEY", "fixture");
    await seedFrontier("artist");
    await db.batch(
      IDS.map((id) => ({
        args: [id, id, id, id, NOW, NOW],
        sql: `insert into artists (id, name, slug, mbid, created_at, updated_at)
              values (?, ?, ?, ?, ?, ?)`,
      })),
      "write",
    );
    const pages = IDS.map((id) => ({ pageviews: 3, value: `/artist/${id}` }));
    const summary = await recordDemand({
      fetchImpl: (async () => Response.json({ pages })) as unknown as typeof fetch,
      now: new Date(NOW),
    });

    expect(summary.frontierPromoted).toBe(IDS.length);
    await expectPlans(
      /update crawl_frontier set demand_rank = 0/,
      "sqlite_autoindex_crawl_frontier_1 (id=?)",
      /crawl_frontier_pick_idx/,
    );
    await expectPlans(
      /where demand_rank <> 0/,
      "sqlite_autoindex_crawl_frontier_1 (id=?)",
      /SCAN crawl_frontier|crawl_frontier_pick_idx/,
    );
  });

  it("re-arms skipped releases and released holds by key", async () => {
    await seedFrontier("release", {
      note: "disabled own label at terminal hop",
      releaseLabelSlug: "label-one",
      state: "skipped",
    });
    await db.batch(
      IDS.map((id) => ({
        args: [`hold-${id}`, NOW, NOW],
        sql: `insert into crawl_release_holds
                (release_mbid, label_id, artists, track_count, reason, threshold_year, state, created_at,
                 updated_at)
              values (?, 'label-one', '[]', 1, 'before_label_era', 2000, 'released', ?, ?)`,
      })),
      "write",
    );
    await initializeCrawlPhase();
    await prepareCrawlPhase({ limit: 1, maxHop: 3 }).catch(() => undefined);

    await expectPlans(
      /update crawl_frontier set state = 'pending', cursor = 0, note = null/,
      "sqlite_autoindex_crawl_frontier_1 (id=?)",
      /crawl_frontier_pick_idx/,
    );
    await expectPlans(
      /update crawl_release_holds set rearmed_at/,
      "sqlite_autoindex_crawl_release_holds_1 (release_mbid=?)",
      /crawl_release_holds_state_idx/,
    );
  });

  it("resolves a small ranking batch's duplicates from its own identity keys", async () => {
    await refreshCatalogueRankStateCache();
    await seedCatalogueTrack(db, { trackId: "rank-one" });
    await db.batch(
      [
        {
          args: ["GBAAA2600001", "rank-one"],
          sql: "update tracks set isrc = ?, has_isrc = 1 where track_id = ?",
        },
        updateTrackDuplicateIsrcStatement("rank-one", "GBAAA2600001"),
      ],
      "write",
    );
    await db.execute({
      args: [NOW],
      sql: `insert into due_work
              (work_kind, subject_type, subject_id, state, sort_key, next_due_at, source_version,
               generation, updated_at)
            values ('catalogue-rank', 'track', 'rank-one', 'ready', '', '', 'v', 'live', ?)`,
    });
    await rankCatalogue(1);

    await expectPlans(
      /partition by duplicate_keys\.match_key/,
      "SEARCH duplicate_keys USING COVERING INDEX track_duplicate_keys_match_key_track_id_idx",
      /tracks_catalogue_capture_idx/,
    );
    await expectPlans(
      /partition by duplicate_keys\.normalized_isrc/,
      "SEARCH duplicate_keys USING COVERING INDEX track_duplicate_keys_isrc_track_id_idx",
      /tracks_catalogue_capture_idx/,
    );
  });
});
