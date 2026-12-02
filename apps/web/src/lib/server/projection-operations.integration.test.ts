import { createClient, type Client, type InStatement } from "@libsql/client";
import { ProjectionStatusSchema } from "@fluncle/contracts/orpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCAL_DB_CONCURRENCY } from "../database-concurrency";
import { CATALOGUE_RANK_STATE_KEY } from "./catalogue-rank-state";
import { crawlDueDefinitionVersion } from "./crawl-due-work";
import { DUE_WORK_CATALOGUE_RANK_REPAIR_SUBJECT_ID } from "./due-work";
import { DUE_WORK_BACKFILLS } from "./due-work-registry";
import {
  advanceProjectionAudit,
  PROJECTION_AUDIT_SETTING_KEYS,
  PROJECTION_AUDIT_VERSIONS,
  readProjectionAuditEvidence,
  type ProjectionAuditTarget,
} from "./projection-audit";
import {
  PUBLIC_AGGREGATE_DURATION_GENERATION_KEY,
  PUBLIC_AGGREGATE_VISIBILITY_VERSION,
  PUBLIC_AGGREGATE_VISIBILITY_VERSION_KEY,
  readCurrentProjectedTrackHubAnchors,
  readProjectedDefaultTrackTotal,
} from "./public-projection-cutover";
import {
  markPublicTrackSourceChangedStatements,
  publicTrackSourceVersion,
  readPublicProjectionAuditChunk,
  readTrackAnchorSourcePage,
  type TrackAnchorSourceCursor,
} from "./public-projections";
import {
  advanceProjectionFenceStatement,
  CRAWL_DUE_AUDIT_FENCE_KEY,
  TRACK_DUE_AUDIT_FENCE_KEY,
} from "./projection-fences";
import {
  advanceProjectionFor,
  advancePublicAnchors,
  getProjectionStatusFor,
  PublicAnchorRebuildCountMismatchError,
  setProjectionCutoverFor,
} from "./projection-operations";
import { TRACKS_HUB_ANCHOR_ADDRESS, TRACKS_HUB_PAGE_SIZE } from "./tracks-hub";

const EMPTY_DIGEST = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("projection production operations", () => {
  let db = createClient({ concurrency: LOCAL_DB_CONCURRENCY, url: ":memory:" });

  beforeEach(async () => {
    db = createClient({ concurrency: LOCAL_DB_CONCURRENCY, url: ":memory:" });
    await db.executeMultiple(`
      create table settings (key text primary key, value text not null);
      create table due_work (
        work_kind text not null, subject_type text not null, subject_id text not null default '',
        state text not null, sort_key text not null default '', next_due_at text not null default '',
        claim_expires_at text, generation text not null default '', updated_at text not null default '',
        repair_entered_at text,
        primary key (work_kind, subject_type, subject_id)
      );
      create index due_work_ready_idx on due_work(work_kind, state, sort_key, subject_id)
        where state = 'ready';
      create index due_work_scheduled_idx on due_work(work_kind, state, next_due_at, subject_id)
        where state = 'scheduled';
      create index due_work_repair_idx on due_work(state, subject_type, subject_id)
        where state = 'repair';
      create index due_work_lease_idx on due_work(state, claim_expires_at, work_kind, subject_id)
        where state = 'leased';
      create table due_work_rebuilds (
        work_kind text not null, subject_type text not null, state text not null,
        scanned_count integer not null, projected_count integer not null,
        generation text not null default 'complete', cursor text, definition_version text,
        started_at text not null default '', updated_at text not null default '', completed_at text,
        primary key (work_kind, subject_type)
      );
      create table crawl_frontier (
        id text primary key, kind text not null default 'release', hop integer not null default 0,
        demand_rank integer not null default 0, created_at text not null default '',
        label_slug text, parent_id text, updated_at text not null default ''
      );
      create table crawl_due_work (
        node_id text primary key, state text not null, hop integer not null default 0,
        demand_rank integer not null default 0, created_at text not null default '',
        next_due_at text, claim_expires_at text, generation text not null default '',
        updated_at text not null default '', claim_position integer, claim_token text,
        claimed_by text, label_slug text, node_kind text not null default 'release',
        parent_id text, repair_entered_at text, source_version text not null default '',
        storable_rank integer not null default 0
      );
      create index crawl_due_work_ready_idx
        on crawl_due_work(state, hop, demand_rank, created_at, node_id) where state = 'ready';
      create index crawl_due_work_scheduled_idx
        on crawl_due_work(state, next_due_at, node_id) where state = 'scheduled';
      create index crawl_due_work_repair_idx
        on crawl_due_work(state, node_id) where state = 'repair';
      create index crawl_due_work_lease_idx
        on crawl_due_work(state, claim_expires_at, node_id) where state = 'leased';
      create table crawl_projection_repairs (
        source_epoch integer not null default 0, source_type text not null default '',
        source_id text not null, source_version text not null default '',
        created_at text not null default '', updated_at text not null default ''
      );
      create index crawl_projection_repairs_order_idx
        on crawl_projection_repairs(source_epoch, source_type, source_id);
      create table crawl_due_work_rebuilds (
        scope text primary key, state text not null, scanned_count integer not null,
        projected_count integer not null, source_digest text, projected_digest text,
        generation text not null default 'complete', cursor text, definition_version text,
        started_at text not null default '', updated_at text not null default '', completed_at text
      );
      create table projection_repairs (
        projection text not null, source_epoch integer not null default 0,
        subject_type text not null default '', subject_id text not null default '',
        source_version text not null default '', created_at text not null default '',
        updated_at text not null default '',
        primary key (projection, subject_type, subject_id)
      );
      create index projection_repairs_order_idx
        on projection_repairs(projection, source_epoch, subject_type, subject_id);
      create table tracks (
        track_id text primary key, release_date text, key text, label_id text,
        duration_ms integer not null default 210000,
        title text not null default '',
        has_embedding integer not null default 0
      );
      create index tracks_release_date_track_id_idx on tracks(release_date desc, track_id desc);
      create index tracks_label_id_idx on tracks(label_id, track_id);
      create table track_artists (
        track_id text not null, artist_id text not null, role text,
        primary key (track_id, artist_id)
      );
      create index track_artists_artist_id_idx on track_artists(artist_id);
      create table findings (track_id text primary key);
      create table labels (id text primary key, seed_state text);
      create table artists (id text primary key);
      create table artist_qualification_contributions (
        track_id text not null, artist_id text not null,
        certified_contribution integer not null, enabled_credit_half_units integer not null,
        primary key (track_id, artist_id)
      );
      create table artist_qualification (
        artist_id text primary key, certified_finding_count integer not null,
        enabled_credit_half_units integer not null, is_qualified integer not null
      );
      create table public_aggregate_membership (
        track_id text primary key, release_date_bucket text, key_bucket text,
        generation text not null default 'live', source_version text not null default '',
        updated_at text not null default ''
      );
      create table public_aggregate_counts (
        aggregate_kind text not null, bucket text not null, track_count integer not null,
        generation text not null default 'live', source_version text not null default '',
        updated_at text not null default '',
        primary key (aggregate_kind, bucket)
      );
      create table public_aggregate_state (
        scope text primary key, state text not null, scanned_count integer not null,
        projected_entry_count integer not null, source_digest text, projected_digest text,
        source_epoch integer not null, aggregate_epoch integer not null,
        default_track_total integer not null, release_hub_order_epoch integer not null,
        generation text not null, cursor text, source_entry_count integer not null default 0,
        rebuild_start_epoch integer not null default 0, started_at text not null default '',
        updated_at text not null default '', completed_at text
      );
      create table artist_qualification_state (
        scope text primary key, state text not null, scanned_count integer not null,
        projected_qualified_count integer not null, source_digest text, projected_digest text,
        source_epoch integer not null, projection_epoch integer not null,
        generation text not null default 'complete', cursor text,
        source_qualified_count integer not null default 0,
        rebuild_start_epoch integer not null default 0, started_at text not null default '',
        updated_at text not null default '', completed_at text
      );
      create table hub_page_anchor_validity (
        hub text not null, clause_hash text not null, anchor_format_version integer not null,
        order_epoch integer not null, generation text not null, published_at text,
        primary key (hub, clause_hash)
      );
      create table hub_page_anchors (
        hub text not null, clause_hash text not null, anchors_json text not null,
        fingerprint text not null default '', computed_at text not null default '',
        primary key (hub, clause_hash)
      );
    `);

    for (const definition of DUE_WORK_BACKFILLS) {
      await db.execute({
        args: [definition.workKind, definition.subjectType, definition.definitionVersion],
        sql: `insert into due_work_rebuilds
          (work_kind, subject_type, state, scanned_count, projected_count, definition_version)
          values (?, ?, 'complete', 0, 0, ?)`,
      });
    }
    await db.execute({
      args: [EMPTY_DIGEST, EMPTY_DIGEST, crawlDueDefinitionVersion()],
      sql: `insert into crawl_due_work_rebuilds
        (scope, state, scanned_count, projected_count, source_digest, projected_digest,
         definition_version)
        values ('frontier', 'complete', 0, 0, ?, ?, ?)`,
    });
    await db.execute({
      args: [EMPTY_DIGEST, EMPTY_DIGEST],
      sql: `insert into public_aggregate_state
        (scope, state, scanned_count, projected_entry_count, source_digest, projected_digest,
         source_epoch, aggregate_epoch, default_track_total, release_hub_order_epoch,
         generation, completed_at)
        values ('tracks', 'complete', 0, 0, ?, ?, 0, 0, 0, 0, 'agg', '2026-01-01')`,
    });
    await db.execute({
      args: [PUBLIC_AGGREGATE_DURATION_GENERATION_KEY, "agg:2026-01-01"],
      sql: `insert into settings (key, value) values (?, ?)`,
    });
    await db.execute({
      args: [PUBLIC_AGGREGATE_VISIBILITY_VERSION_KEY, PUBLIC_AGGREGATE_VISIBILITY_VERSION],
      sql: `insert into settings (key, value) values (?, ?)`,
    });
    await db.execute({
      args: [EMPTY_DIGEST, EMPTY_DIGEST],
      sql: `insert into artist_qualification_state
        (scope, state, scanned_count, projected_qualified_count, source_digest, projected_digest,
         source_epoch, projection_epoch) values ('artists', 'complete', 0, 0, ?, ?, 0, 0)`,
    });
    await db.execute({
      args: [TRACKS_HUB_ANCHOR_ADDRESS.hub, TRACKS_HUB_ANCHOR_ADDRESS.clauseHash],
      sql: `insert into hub_page_anchor_validity
        (hub, clause_hash, anchor_format_version, order_epoch, generation)
        values (?, ?, 1, 0, 'agg')`,
    });
    await db.execute({
      args: [
        TRACKS_HUB_ANCHOR_ADDRESS.hub,
        `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:agg:0000000000`,
      ],
      sql: `insert into hub_page_anchors (hub, clause_hash, anchors_json) values (?, ?, '[]')`,
    });
    for (const target of Object.keys(PROJECTION_AUDIT_SETTING_KEYS) as ProjectionAuditTarget[]) {
      await db.execute({
        args: [
          PROJECTION_AUDIT_SETTING_KEYS[target],
          JSON.stringify({
            anchorGeneration: target === "public_aggregates" ? "agg" : null,
            anchorOrderEpoch: target === "public_aggregates" ? 0 : null,
            buckets: {},
            complete: true,
            cursor: null,
            definition: DUE_WORK_BACKFILLS.length,
            lane: "complete",
            matched: true,
            projectedCount: 0,
            projectedDigest: "0".repeat(64),
            sourceCount: 0,
            sourceDigest: "0".repeat(64),
            sourceEpoch:
              target === "artist_qualification" || target === "public_aggregates" ? 0 : null,
            sourceFence: 0,
            startedAt: "2026-01-01T00:00:00.000Z",
            target,
            version: PROJECTION_AUDIT_VERSIONS[target],
          }),
        ],
        sql: `insert into settings (key, value) values (?, ?)`,
      });
    }
  });

  afterEach(() => db.close());

  it("restarts a complete aggregate generation when its duration marker is missing and lands the key in bounded steps", async () => {
    await db.execute({
      args: [PUBLIC_AGGREGATE_DURATION_GENERATION_KEY],
      sql: "delete from settings where key = ?",
    });
    const initialStatus = ProjectionStatusSchema.parse(await getProjectionStatusFor(db));
    expect(initialStatus.projections.publicAggregates.durationGenerationReady).toBe(false);

    for (let step = 0; step < 30; step++) {
      await advanceProjectionFor(db, {
        action: "repair",
        includeStatus: false,
        limit: 1,
        target: "public_aggregates",
      });
      if ((await getProjectionStatusFor(db)).projections.publicAggregates.durationGenerationReady) {
        const marker = await db.execute({
          args: [PUBLIC_AGGREGATE_DURATION_GENERATION_KEY],
          sql: "select value from settings where key = ?",
        });
        const state = await db.execute(
          "select generation, completed_at from public_aggregate_state where scope = 'tracks'",
        );
        const generation = state.rows[0]?.generation;
        const completedAt = state.rows[0]?.completed_at;
        if (typeof generation !== "string" || typeof completedAt !== "string") {
          throw new Error("aggregate rebuild did not complete");
        }
        expect(marker.rows[0]?.value).toBe(`${generation}:${completedAt}`);
        return;
      }
    }
    throw new Error("aggregate duration generation did not land within 30 bounded steps");
  });

  it("finishes one bounded duration generation despite a new track and changed key between steps", async () => {
    await db.executeMultiple(`
      insert into tracks (track_id, release_date, key) values
        ('a', '2026-01-01', 'Am'), ('b', '2026-01-01', 'Bm');
      delete from settings where key = '${PUBLIC_AGGREGATE_DURATION_GENERATION_KEY}';
    `);

    await advanceProjectionFor(db, {
      action: "repair",
      includeStatus: false,
      limit: 1,
      target: "public_aggregates",
    });
    const opened = await db.execute(
      "select generation, state from public_aggregate_state where scope = 'tracks'",
    );
    const generation = opened.rows[0]?.generation;
    if (typeof generation !== "string") {
      throw new Error("aggregate generation did not open");
    }
    expect(opened.rows[0]?.state).toBe("running");

    await db.batch(
      [
        {
          args: [],
          sql: "insert into tracks (track_id, release_date, key) values ('0', '2026-01-01', 'Cm')",
        },
        ...markPublicTrackSourceChangedStatements(
          "0",
          publicTrackSourceVersion({ key: "Cm", releaseDate: "2026-01-01" }),
          { now: "2026-01-02T00:00:00.000Z" },
        ),
        { args: [], sql: "update tracks set key = 'Dm' where track_id = 'a'" },
        ...markPublicTrackSourceChangedStatements(
          "a",
          publicTrackSourceVersion({ key: "Dm", releaseDate: "2026-01-01" }),
          { now: "2026-01-02T00:00:00.000Z" },
        ),
      ],
      "write",
    );

    for (let step = 0; step < 20; step += 1) {
      await advanceProjectionFor(db, {
        action: "repair",
        includeStatus: false,
        limit: 1,
        target: "public_aggregates",
      });
      const state = await db.execute(
        "select generation, state, completed_at from public_aggregate_state where scope = 'tracks'",
      );
      expect(state.rows[0]?.generation).toBe(generation);
      if (state.rows[0]?.state === "complete") {
        const completedAt = state.rows[0]?.completed_at;
        if (typeof completedAt !== "string") {
          throw new Error("aggregate generation has no completion timestamp");
        }
        const marker = await db.execute({
          args: [PUBLIC_AGGREGATE_DURATION_GENERATION_KEY],
          sql: "select value from settings where key = ?",
        });
        expect(marker.rows[0]?.value).toBe(`${generation}:${completedAt}`);
        await db.execute(`insert into settings (key, value)
          values ('public_projection_cutover_enabled', 'true')`);
        expect(await readProjectedDefaultTrackTotal(db)).toBe(3);
        for (let repairStep = 0; repairStep < 10; repairStep += 1) {
          await advanceProjectionFor(db, {
            action: "repair",
            includeStatus: false,
            limit: 1,
            target: "public_aggregates",
          });
          const settled = await db.execute(`select generation, source_epoch, aggregate_epoch,
            (select count(*) from projection_repairs where projection = 'public_aggregates')
              as repairs from public_aggregate_state where scope = 'tracks'`);
          expect(settled.rows[0]?.generation).toBe(generation);
          if (
            Number(settled.rows[0]?.repairs) === 0 &&
            settled.rows[0]?.source_epoch === settled.rows[0]?.aggregate_epoch
          ) {
            const membership = await db.execute(
              "select track_id, key_bucket from public_aggregate_membership order by track_id",
            );
            expect(membership.rows).toEqual([
              { key_bucket: "Cm", track_id: "0" },
              { key_bucket: "Dm", track_id: "a" },
              { key_bucket: "Bm", track_id: "b" },
            ]);
            expect(await readProjectedDefaultTrackTotal(db)).toBe(3);
            return;
          }
        }
        throw new Error("aggregate repair debt did not drain after the bounded generation");
      }
    }
    throw new Error("duration generation did not finish within 20 bounded steps");
  });

  it("reports dark readiness and opens only fixed setting keys", async () => {
    const before = await getProjectionStatusFor(db);
    expect(before.cutovers).toEqual({
      crawlDueWork: false,
      publicProjections: false,
      trackDueWork: false,
    });
    expect(before.readyToOpen).toEqual({
      crawlDueWork: true,
      publicProjections: true,
      trackDueWork: true,
    });

    const after = await setProjectionCutoverFor(db, {
      enabled: true,
      target: "track_due_work",
    });
    expect(after.cutovers.trackDueWork).toBe(true);
    expect(
      (await db.execute(`select key, value from settings`)).rows.map((row) => [row.key, row.value]),
    ).toContainEqual(["track_work_due_cutover_enabled", "true"]);

    const publicStatus = await setProjectionCutoverFor(db, {
      enabled: true,
      target: "public_projections",
    });
    expect(publicStatus.cutovers.publicProjections).toBe(true);
  });

  it("invalidates track audit evidence from the prior tuple definition", async () => {
    await db.execute({
      args: [PROJECTION_AUDIT_SETTING_KEYS.track_due_work],
      sql: `update settings set value = json_set(value, '$.version', 3) where key = ?`,
    });

    expect(await readProjectionAuditEvidence(db, "track_due_work")).toBeUndefined();
    expect((await getProjectionStatusFor(db)).readyToOpen.trackDueWork).toBe(false);
    await expect(
      setProjectionCutoverFor(db, { enabled: true, target: "track_due_work" }),
    ).rejects.toThrow(/not converged/);

    const auditClient = {
      batch: db.batch.bind(db),
      execute: async (statement: InStatement | string) => {
        const sql = typeof statement === "string" ? statement : statement.sql;
        return sql.includes("from tracks t")
          ? db.execute(`select 1 where 0`)
          : db.execute(statement);
      },
    };
    expect(await advanceProjectionAudit(auditClient, "track_due_work", 100)).toMatchObject({
      complete: false,
    });
    const restarted = await db.execute({
      args: [PROJECTION_AUDIT_SETTING_KEYS.track_due_work],
      sql: `select value from settings where key = ?`,
    });
    const restartedValue = restarted.rows[0]?.value;
    if (typeof restartedValue !== "string") {
      throw new Error("fresh track audit evidence was not persisted as JSON text");
    }
    expect(JSON.parse(restartedValue)).toMatchObject({
      complete: false,
      version: PROJECTION_AUDIT_VERSIONS.track_due_work,
    });
  });

  it("caps growing-table probes, reports truncation, and keeps every probe on its fixed index", async () => {
    for (let index = 0; index < 125; index += 1) {
      const id = String(index).padStart(3, "0");
      await db.execute({
        args: [`ready-${id}`],
        sql: `insert into due_work
          (work_kind, subject_type, subject_id, state) values ('finding.note', 'track', ?, 'ready')`,
      });
      await db.execute({
        args: [`repair-${id}`],
        sql: `insert into due_work
          (work_kind, subject_type, subject_id, state) values ('source-repair', 'track', ?, 'repair')`,
      });
    }

    let captured: InStatement[] = [];
    const traced = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        captured = statements;
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };
    const status = await getProjectionStatusFor(traced);
    expect(status.projections.trackDueWork.backlog.ready).toEqual({
      count: 100,
      truncated: true,
    });
    expect(status.projections.trackDueWork.repairs.total).toEqual({
      count: 100,
      truncated: true,
    });
    expect(status.projections.trackDueWork.ready).toBe(false);

    const expectedIndexes = [
      "due_work_ready_idx",
      "due_work_scheduled_idx",
      "due_work_lease_idx",
      "due_work_repair_idx",
      "crawl_due_work_ready_idx",
      "crawl_due_work_scheduled_idx",
      "crawl_due_work_lease_idx",
      "crawl_due_work_repair_idx",
      "crawl_projection_repairs_order_idx",
      "projection_repairs_order_idx",
      "projection_repairs_order_idx",
    ];
    const probes = captured.slice(1, 12);
    expect(probes).toHaveLength(expectedIndexes.length);
    for (const [index, statement] of probes.entries()) {
      const sql = typeof statement === "string" ? statement : statement.sql;
      const args = typeof statement === "string" ? [] : statement.args;
      expect(sql.toLowerCase()).not.toMatch(/count\s*\(|group\s+by/);
      expect(sql.toLowerCase()).toContain("limit ?");
      const plan = await db.execute({
        args,
        sql: `explain query plan ${sql}`,
      });
      const detail = plan.rows
        .flatMap((row) => (typeof row.detail === "string" ? [row.detail] : []))
        .join("\n");
      expect(detail).toContain(expectedIndexes[index]);
      expect(detail).not.toContain("USE TEMP B-TREE");
    }
  });

  it("reports direct crawl debt age from its immutable repair-entry time", async () => {
    const repairEnteredAt = "2025-01-01T00:00:00.000Z";
    await db.execute({
      args: [repairEnteredAt],
      sql: `insert into crawl_due_work
        (node_id, state, created_at, updated_at, repair_entered_at)
        values ('direct-crawl-with-age', 'repair', '2020-01-01T00:00:00.000Z',
          '2021-01-01T00:00:00.000Z', ?)`,
    });

    const readStartedAt = Date.now();
    const status = await getProjectionStatusFor(db);
    const readEndedAt = Date.now();
    const age = status.projections.crawlDueWork.oldestOutstandingMarkerAge;
    const markerTime = Date.parse(repairEnteredAt);

    expect(age.ageMs).toBeGreaterThanOrEqual(readStartedAt - markerTime);
    expect(age.ageMs).toBeLessThanOrEqual(readEndedAt - markerTime);
    expect(age).toMatchObject({ reason: null, truncated: false });
  });

  it("reports immutable repair-entry ages across track, direct crawl, and fanout debt", async () => {
    const createdAt = {
      artist: "2025-01-01T00:00:00.000Z",
      crawlFanout: "2025-01-01T02:00:00.000Z",
      publicAggregate: "2025-01-01T01:00:00.000Z",
      track: "2025-01-01T03:00:00.000Z",
    };
    const crawlDirectRepairEnteredAt = "2024-12-31T23:00:00.000Z";
    await db.batch([
      {
        args: ["track-with-age", "2020-01-01T00:00:00.000Z", createdAt.track],
        sql: `insert into due_work
          (work_kind, subject_type, subject_id, state, updated_at, repair_entered_at)
          values ('source-repair', 'track', ?, 'repair', ?, ?)`,
      },
      {
        args: ["crawl-direct", "2020-01-01T00:00:00.000Z", crawlDirectRepairEnteredAt],
        sql: `insert into crawl_due_work (node_id, state, created_at, repair_entered_at)
          values (?, 'repair', ?, ?)`,
      },
      {
        args: [1, "crawl-fanout", createdAt.crawlFanout],
        sql: `insert into crawl_projection_repairs (source_epoch, source_id, created_at)
          values (?, ?, ?)`,
      },
      {
        args: [1, "aggregate-oldest", createdAt.publicAggregate],
        sql: `insert into projection_repairs
          (projection, source_epoch, subject_type, subject_id, created_at)
          values ('public_aggregates', ?, 'track', ?, ?)`,
      },
      {
        args: [2, "aggregate-newer", "2025-01-01T04:00:00.000Z"],
        sql: `insert into projection_repairs
          (projection, source_epoch, subject_type, subject_id, created_at)
          values ('public_aggregates', ?, 'track', ?, ?)`,
      },
      {
        args: [1, "artist-oldest", createdAt.artist],
        sql: `insert into projection_repairs
          (projection, source_epoch, subject_type, subject_id, created_at)
          values ('artist_qualification', ?, 'artist', ?, ?)`,
      },
    ]);

    const readStartedAt = Date.now();
    const status = await getProjectionStatusFor(db);
    const readEndedAt = Date.now();
    const expectExactAge = (ageMs: number | null, timestamp: string) => {
      const markerTime = Date.parse(timestamp);
      expect(ageMs).toBeGreaterThanOrEqual(readStartedAt - markerTime);
      expect(ageMs).toBeLessThanOrEqual(readEndedAt - markerTime);
    };

    expectExactAge(
      status.projections.crawlDueWork.oldestOutstandingMarkerAge.ageMs,
      crawlDirectRepairEnteredAt,
    );
    expect(status.projections.crawlDueWork.oldestOutstandingMarkerAge.truncated).toBe(false);
    expectExactAge(
      status.projections.publicAggregates.oldestOutstandingMarkerAge.ageMs,
      createdAt.publicAggregate,
    );
    expectExactAge(
      status.projections.artistQualification.oldestOutstandingMarkerAge.ageMs,
      createdAt.artist,
    );
    expectExactAge(
      status.projections.trackDueWork.oldestOutstandingMarkerAge.ageMs,
      createdAt.track,
    );
    expect(status.projections.trackDueWork.oldestOutstandingMarkerAge).toMatchObject({
      reason: null,
      truncated: false,
    });
  });

  it("reports the catalogue-rank rebuild marker apart from outstanding track debt age", async () => {
    const rankCreatedAt = "2025-01-01T00:00:00.000Z";
    const ordinaryCreatedAt = "2025-01-01T06:00:00.000Z";
    await db.batch([
      {
        args: [
          DUE_WORK_CATALOGUE_RANK_REPAIR_SUBJECT_ID,
          "2020-01-01T00:00:00.000Z",
          rankCreatedAt,
        ],
        sql: `insert into due_work
          (work_kind, subject_type, subject_id, state, updated_at, repair_entered_at)
          values ('source-repair', 'track', ?, 'repair', ?, ?)`,
      },
      {
        args: ["ordinary-track", "2020-01-01T00:00:00.000Z", ordinaryCreatedAt],
        sql: `insert into due_work
          (work_kind, subject_type, subject_id, state, updated_at, repair_entered_at)
          values ('source-repair', 'track', ?, 'repair', ?, ?)`,
      },
    ]);

    const readStartedAt = Date.now();
    const status = await getProjectionStatusFor(db);
    const readEndedAt = Date.now();
    const track = status.projections.trackDueWork;
    const withinRead = (ageMs: number | null, timestamp: string) => {
      const markerTime = Date.parse(timestamp);
      expect(ageMs).toBeGreaterThanOrEqual(readStartedAt - markerTime);
      expect(ageMs).toBeLessThanOrEqual(readEndedAt - markerTime);
    };

    withinRead(track.oldestOutstandingMarkerAge.ageMs, ordinaryCreatedAt);
    withinRead(track.catalogueRankMarkerAgeMs, rankCreatedAt);

    expect(track.repairs.fanout.count).toBe(2);
  });

  it("reports no rank marker age while that marker holds no repair row", async () => {
    await db.execute({
      args: ["ordinary-track-only", "2020-01-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z"],
      sql: `insert into due_work
        (work_kind, subject_type, subject_id, state, updated_at, repair_entered_at)
        values ('source-repair', 'track', ?, 'repair', ?, ?)`,
    });

    const status = await getProjectionStatusFor(db);

    expect(status.projections.trackDueWork.catalogueRankMarkerAgeMs).toBeNull();
    expect(status.projections.trackDueWork.oldestOutstandingMarkerAge.ageMs).not.toBeNull();
  });

  it("keeps fully observed crawl age complete when direct and fanout counts exceed the combined count cap", async () => {
    const directRepairEnteredAt = "2025-01-01T00:00:00.000Z";
    const fanoutCreatedAt = "2025-01-02T00:00:00.000Z";
    await db.batch([
      ...Array.from({ length: 60 }, (_, index) => ({
        args: [`direct-${index}`, directRepairEnteredAt],
        sql: `insert into crawl_due_work
          (node_id, state, repair_entered_at) values (?, 'repair', ?)`,
      })),
      ...Array.from({ length: 60 }, (_, index) => ({
        args: [index + 1, `fanout-${index}`, fanoutCreatedAt],
        sql: `insert into crawl_projection_repairs (source_epoch, source_id, created_at)
          values (?, ?, ?)`,
      })),
    ]);

    const readStartedAt = Date.now();
    const status = await getProjectionStatusFor(db);
    const readEndedAt = Date.now();
    const crawl = status.projections.crawlDueWork;

    expect(crawl.repairs).toEqual({
      direct: { count: 60, truncated: false },
      fanout: { count: 60, truncated: false },
      total: { count: 100, truncated: true },
    });
    expect(crawl.oldestOutstandingMarkerAge.ageMs).toBeGreaterThanOrEqual(
      readStartedAt - Date.parse(directRepairEnteredAt),
    );
    expect(crawl.oldestOutstandingMarkerAge.ageMs).toBeLessThanOrEqual(
      readEndedAt - Date.parse(directRepairEnteredAt),
    );
    expect(crawl.oldestOutstandingMarkerAge).toMatchObject({
      reason: null,
      truncated: false,
    });
  });

  it("marks crawl age truncated when a source probe cannot observe every repair marker", async () => {
    const observedTimestamp = "2025-01-01T00:00:00.000Z";
    const unseenTimestamp = "2020-01-01T00:00:00.000Z";
    await db.batch(
      Array.from({ length: 102 }, (_, index) => ({
        args: [
          `direct-${String(index).padStart(3, "0")}`,
          index === 101 ? unseenTimestamp : observedTimestamp,
        ],
        sql: `insert into crawl_due_work
          (node_id, state, repair_entered_at) values (?, 'repair', ?)`,
      })),
    );

    const readStartedAt = Date.now();
    const status = await getProjectionStatusFor(db);
    const readEndedAt = Date.now();
    const crawl = status.projections.crawlDueWork;

    expect(crawl.repairs.direct).toEqual({ count: 100, truncated: true });
    expect(crawl.oldestOutstandingMarkerAge.truncated).toBe(true);
    expect(crawl.oldestOutstandingMarkerAge.reason).toBeNull();
    expect(crawl.oldestOutstandingMarkerAge.ageMs).toBeGreaterThanOrEqual(
      readStartedAt - Date.parse(observedTimestamp),
    );
    expect(crawl.oldestOutstandingMarkerAge.ageMs).toBeLessThanOrEqual(
      readEndedAt - Date.parse(observedTimestamp),
    );
    expect(crawl.oldestOutstandingMarkerAge.ageMs).toBeLessThan(
      readStartedAt - Date.parse(unseenTimestamp),
    );
  });

  it("reports untimed repair debt as an explicitly truncated unknown age", async () => {
    await db.batch([
      {
        args: [],
        sql: `insert into due_work
          (work_kind, subject_type, subject_id, state, updated_at, repair_entered_at)
          values ('source-repair', 'track', 'legacy-track', 'repair',
            '2020-01-01T00:00:00.000Z', null)`,
      },
      {
        args: [],
        sql: `insert into crawl_due_work
          (node_id, state, created_at, updated_at, repair_entered_at)
          values ('legacy-crawl', 'repair', '2020-01-01T00:00:00.000Z',
            '2021-01-01T00:00:00.000Z', null)`,
      },
    ]);

    const status = await getProjectionStatusFor(db);

    expect(status.projections.trackDueWork.oldestOutstandingMarkerAge).toEqual({
      ageMs: null,
      reason: "marker_timestamp_unavailable",
      truncated: true,
    });
    expect(status.projections.crawlDueWork.oldestOutstandingMarkerAge).toEqual({
      ageMs: null,
      reason: "marker_timestamp_unavailable",
      truncated: true,
    });
  });

  it("marks an age truncated when the bounded epoch-ordered window cannot see every marker", async () => {
    const observedTimestamp = "2025-01-01T00:00:00.000Z";
    const unseenTimestamp = "2020-01-01T00:00:00.000Z";
    await db.batch(
      Array.from({ length: 102 }, (_, index) => ({
        args: [
          index + 1,
          `aggregate-${index + 1}`,
          index === 101 ? unseenTimestamp : observedTimestamp,
        ],
        sql: `insert into projection_repairs
          (projection, source_epoch, subject_type, subject_id, created_at)
          values ('public_aggregates', ?, 'track', ?, ?)`,
      })),
    );

    const readStartedAt = Date.now();
    const status = await getProjectionStatusFor(db);
    const readEndedAt = Date.now();
    const age = status.projections.publicAggregates.oldestOutstandingMarkerAge;

    expect(age.truncated).toBe(true);
    expect(age.reason).toBeNull();
    expect(age.ageMs).toBeGreaterThanOrEqual(readStartedAt - Date.parse(observedTimestamp));
    expect(age.ageMs).toBeLessThanOrEqual(readEndedAt - Date.parse(observedTimestamp));
    expect(age.ageMs).toBeLessThan(readStartedAt - Date.parse(unseenTimestamp));
  });

  it.each([
    ["track_due_work", "repair"],
    ["crawl_due_work", "repair"],
    ["public_aggregates", "repair"],
    ["artist_qualification", "repair"],
    ["track_due_work", "rebuild"],
    ["crawl_due_work", "rebuild"],
    ["public_aggregates", "rebuild"],
    ["artist_qualification", "rebuild"],
    ["track_due_work", "audit"],
    ["crawl_due_work", "audit"],
    ["public_aggregates", "audit"],
    ["artist_qualification", "audit"],
  ] as const)(
    "omits the global status suite for a statusless %s %s advance",
    async (target, action) => {
      if (action === "rebuild") {
        await db.execute({
          args: [PROJECTION_AUDIT_SETTING_KEYS[target]],
          sql: `delete from settings where key = ?`,
        });
      }
      let statusBatches = 0;
      const traced = {
        batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
          if (
            statements.some((statement) => {
              const sql = typeof statement === "string" ? statement : statement.sql;
              return sql.includes("select key, value from settings where key in");
            })
          ) {
            statusBatches += 1;
          }
          return db.batch(statements, mode);
        },
        execute: db.execute.bind(db),
      };

      const result = await advanceProjectionFor(traced, {
        action,
        includeStatus: false,
        limit: 10,
        target,
      });

      expect(result.status).toBeUndefined();
      expect(statusBatches).toBe(0);
    },
  );

  it.each([
    ["track_due_work", "track_work_due_cutover_enabled", "track_due_work"],
    ["crawl_due_work", "crawl_due_cutover_enabled", "crawl_due_work"],
    ["public_aggregates", "public_projection_cutover_enabled", "public_projections"],
    ["artist_qualification", "public_projection_cutover_enabled", "public_projections"],
  ] as const)(
    "blocks the %s cutover after atomically beginning an audit",
    async (target, _cutoverKey, cutover) => {
      await db.execute({
        args: [PROJECTION_AUDIT_SETTING_KEYS[target]],
        sql: `delete from settings where key = ?`,
      });
      if (target === "track_due_work") {
        await db.execute({
          args: [
            CATALOGUE_RANK_STATE_KEY,
            JSON.stringify({ corpus: "v5:stale", embeddedFindings: 0, findings: 0 }),
          ],
          sql: `insert into settings (key, value) values (?, ?)
            on conflict(key) do update set value = excluded.value`,
        });
      }

      const auditClient = {
        batch: db.batch.bind(db),
        execute: async (statement: InStatement | string) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          if (
            (target === "track_due_work" && sql.includes("from tracks t")) ||
            (target === "crawl_due_work" && sql.includes("from crawl_frontier cf"))
          ) {
            return db.execute(`select 1 where 0`);
          }
          return typeof statement === "string" ? db.execute(statement) : db.execute(statement);
        },
      };
      const audit = await advanceProjectionAudit(auditClient, target, 1);
      expect(audit.complete).toBe(false);
      const saved = await db.execute({
        args: [PROJECTION_AUDIT_SETTING_KEYS[target]],
        sql: `select value from settings where key = ?`,
      });
      const savedValue = saved.rows[0]?.value;
      expect(typeof savedValue).toBe("string");
      if (typeof savedValue !== "string") {
        throw new Error("projection audit state was not stored as JSON text");
      }
      expect(JSON.parse(savedValue)).toMatchObject({ complete: false, target });
      if (target === "track_due_work") {
        const rankState = await db.execute({
          args: [CATALOGUE_RANK_STATE_KEY],
          sql: `select value from settings where key = ?`,
        });
        expect(rankState.rows[0]?.value).not.toBe(
          JSON.stringify({ corpus: "v5:stale", embeddedFindings: 0, findings: 0 }),
        );
      }
      await expect(setProjectionCutoverFor(db, { enabled: true, target: cutover })).rejects.toThrow(
        /not converged/,
      );
    },
  );

  it.each([
    ["track_due_work", "track_work_due_cutover_enabled"],
    ["crawl_due_work", "crawl_due_cutover_enabled"],
    ["public_aggregates", "public_projection_cutover_enabled"],
    ["artist_qualification", "public_projection_cutover_enabled"],
  ] as const)(
    "does not read a %s audit page when the cutover opens before initialization",
    async (target, cutoverKey) => {
      await db.execute({
        args: [PROJECTION_AUDIT_SETTING_KEYS[target]],
        sql: `delete from settings where key = ?`,
      });
      await db.execute({
        args: [cutoverKey],
        sql: `insert into settings (key, value) values (?, 'true')`,
      });
      let conditionalSeen = false;
      let callsAfterConditional = 0;
      const traced = {
        batch: db.batch.bind(db),
        execute: async (statement: InStatement | string) => {
          if (conditionalSeen) {
            callsAfterConditional += 1;
          }
          const sql = typeof statement === "string" ? statement : statement.sql;
          const result =
            typeof statement === "string"
              ? await db.execute(statement)
              : await db.execute(statement);
          if (sql.includes("select ?, ? where not exists")) {
            conditionalSeen = true;
          }
          return result;
        },
      };

      await expect(advanceProjectionAudit(traced, target, 1)).rejects.toThrow(
        /projection audit requires a dark target/,
      );
      expect(conditionalSeen).toBe(true);
      expect(callsAfterConditional).toBe(0);
      expect(
        (
          await db.execute({
            args: [PROJECTION_AUDIT_SETTING_KEYS[target]],
            sql: `select value from settings where key = ?`,
          })
        ).rows,
      ).toHaveLength(0);
    },
  );

  it.each([
    "track_due_work",
    "crawl_due_work",
    "public_aggregates",
    "artist_qualification",
  ] as const)(
    "rejects a %s audit when its target-local repair debt is non-empty",
    async (target) => {
      if (target === "track_due_work") {
        await db.execute(`insert into due_work (work_kind, subject_type, state)
        values ('finding.note', 'track', 'repair')`);
      } else if (target === "crawl_due_work") {
        await db.execute(`insert into crawl_due_work (node_id, state) values ('repair', 'repair')`);
      } else {
        await db.execute({
          args: [target],
          sql: `insert into projection_repairs
          (projection, subject_type, subject_id, source_epoch, source_version)
          values (?, 'track', 'repair', 0, 'repair')`,
        });
      }

      await expect(
        advanceProjectionFor(db, {
          action: "audit",
          includeStatus: false,
          limit: 10,
          target,
        }),
      ).rejects.toThrow(/dark, rebuilt target with no repair debt/);
    },
  );

  it.each(["repair", "rebuild"] as const)(
    "does not report public aggregate %s completion from a raced anchor generation",
    async (action) => {
      if (action === "rebuild") {
        await db.execute({
          args: [PROJECTION_AUDIT_SETTING_KEYS.public_aggregates],
          sql: `delete from settings where key = ?`,
        });
      }
      let raced = false;
      const racingClient = {
        batch: db.batch.bind(db),
        execute: async (statement: InStatement | string) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          if (!raced && sql.includes("select anchors_json, clause_hash from hub_page_anchors")) {
            raced = true;
            await db.execute(`update public_aggregate_state
              set generation = generation || '-raced',
                  release_hub_order_epoch = release_hub_order_epoch + 1
              where scope = 'tracks'`);
          }
          return typeof statement === "string" ? db.execute(statement) : db.execute(statement);
        },
      };
      let result: Awaited<ReturnType<typeof advanceProjectionFor>> | undefined;
      const attempts = 1;
      for (let attempt = 0; attempt < attempts && !raced; attempt += 1) {
        result = await advanceProjectionFor(racingClient, {
          action,
          includeStatus: false,
          limit: 10,
          target: "public_aggregates",
        });
      }

      expect(raced).toBe(true);
      expect(result).toMatchObject({ complete: false, status: undefined });
    },
  );

  it("refuses an open with repair debt but always permits the rollback close", async () => {
    await db.execute(`insert into due_work (work_kind, subject_type, state)
      values ('finding.note', 'track', 'repair')`);
    await expect(
      setProjectionCutoverFor(db, { enabled: true, target: "track_due_work" }),
    ).rejects.toThrow(/not converged/);

    const closed = await setProjectionCutoverFor(db, {
      enabled: false,
      target: "track_due_work",
    });
    expect(closed.cutovers.trackDueWork).toBe(false);
  });

  it("reports artist repair completion from remaining debt after zero-expansion fanout", async () => {
    await db.execute(`insert into projection_repairs
      (projection, subject_type, subject_id, source_epoch, source_version)
      values ('artist_qualification', 'label', 'empty-label', 1, 'initial')`);

    const drained = await advanceProjectionFor(db, {
      action: "repair",
      limit: 10,
      target: "artist_qualification",
    });
    expect(drained).toMatchObject({ complete: true, processed: 1, scheduled: 0 });
    expect(
      (
        await db.execute(`select 1 from projection_repairs
          where projection = 'artist_qualification'`)
      ).rows,
    ).toHaveLength(0);

    await db.execute(`insert into projection_repairs
      (projection, subject_type, subject_id, source_epoch, source_version)
      values ('artist_qualification', 'label', 'refreshed-label', 1, 'initial')`);
    let refreshed = false;
    const racingClient = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        const deletesLabelMarker = statements.some((statement) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          return sql.includes("delete from projection_repairs");
        });
        if (!refreshed && deletesLabelMarker) {
          refreshed = true;
          await db.execute(`update projection_repairs
            set source_epoch = 2, source_version = 'refreshed'
            where projection = 'artist_qualification' and subject_type = 'label'
              and subject_id = 'refreshed-label'`);
        }
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };

    const retained = await advanceProjectionFor(racingClient, {
      action: "repair",
      limit: 10,
      target: "artist_qualification",
    });
    expect(refreshed).toBe(true);
    expect(retained).toMatchObject({ complete: false, processed: 0, scheduled: 0 });
    expect(
      (
        await db.execute(`select source_epoch, source_version from projection_repairs
          where projection = 'artist_qualification' and subject_type = 'label'
            and subject_id = 'refreshed-label'`)
      ).rows[0],
    ).toMatchObject({ source_epoch: 2, source_version: "refreshed" });
  });

  it("drains a zero-expansion label prefix before the bounded repair budget starves older artist debt", async () => {
    await db.execute(`insert into artists (id) values ('aged-artist')`);
    await db.execute(`update artist_qualification_state
      set source_epoch = 2, projection_epoch = 0 where scope = 'artists'`);
    await db.batch([
      ...Array.from({ length: 6 }, (_, index) => ({
        args: [`empty-label-${index}`, `label-${index}`],
        sql: `insert into projection_repairs
          (projection, subject_type, subject_id, source_epoch, source_version, created_at)
          values ('artist_qualification', 'label', ?, 2, ?, '2026-01-02T00:00:00.000Z')`,
      })),
      {
        args: [],
        sql: `insert into projection_repairs
          (projection, subject_type, subject_id, source_epoch, source_version, created_at)
          values ('artist_qualification', 'artist', 'aged-artist', 1, 'artist-1',
            '2026-01-01T00:00:00.000Z')`,
      },
    ]);

    let labelPrefixStatement: InStatement | string | undefined;
    const traced = {
      batch: db.batch.bind(db),
      execute: async (statement: InStatement | string) => {
        const sql = typeof statement === "string" ? statement : statement.sql;
        if (sql.includes("order by projection, subject_type, subject_id limit ?")) {
          labelPrefixStatement = statement;
        }
        return db.execute(statement);
      },
    };

    let complete = false;
    let processed = 0;
    let steps = 0;
    while (!complete && steps < 4) {
      const result = await advanceProjectionFor(traced, {
        action: "repair",
        includeStatus: false,
        limit: 10,
        target: "artist_qualification",
      });
      complete = result.complete;
      processed += result.processed;
      steps += 1;
    }

    expect({ complete, processed, steps }).toEqual({ complete: true, processed: 7, steps: 1 });
    expect(
      (
        await db.execute(`select subject_type, subject_id from projection_repairs
          where projection = 'artist_qualification'`)
      ).rows,
    ).toEqual([]);
    expect(
      (
        await db.execute(`select projection_epoch, source_epoch from artist_qualification_state
          where scope = 'artists'`)
      ).rows[0],
    ).toMatchObject({ projection_epoch: 2, source_epoch: 2 });
    if (labelPrefixStatement === undefined) {
      throw new Error("artist label-prefix query was not captured");
    }
    const prefixSql =
      typeof labelPrefixStatement === "string" ? labelPrefixStatement : labelPrefixStatement.sql;
    const prefixArgs =
      typeof labelPrefixStatement === "string" ? [] : (labelPrefixStatement.args ?? []);
    const prefixPlan = await db.execute({
      args: prefixArgs,
      sql: `explain query plan ${prefixSql}`,
    });
    const prefixPlanDetail = prefixPlan.rows
      .flatMap((row) => (typeof row.detail === "string" ? [row.detail] : []))
      .join("\n");
    expect(prefixPlanDetail).toContain("sqlite_autoindex_projection_repairs_1");
    expect(prefixPlanDetail).not.toContain("projection_repairs_order_idx");
    expect(prefixPlanDetail).not.toContain("USE TEMP B-TREE");
  });

  it("caps one empty-label prefix drain at the existing 50-marker write subpage", async () => {
    await db.batch(
      Array.from({ length: 51 }, (_, index) => ({
        args: [`empty-label-${String(index).padStart(2, "0")}`, `label-${index}`],
        sql: `insert into projection_repairs
          (projection, subject_type, subject_id, source_epoch, source_version)
          values ('artist_qualification', 'label', ?, 1, ?)`,
      })),
    );

    const result = await advanceProjectionFor(db, {
      action: "repair",
      includeStatus: false,
      limit: 500,
      target: "artist_qualification",
    });
    expect(result).toMatchObject({ complete: false, processed: 50, scheduled: 0 });
    expect(
      (
        await db.execute(`select subject_id from projection_repairs
          where projection = 'artist_qualification' and subject_type = 'label'`)
      ).rows,
    ).toEqual([{ subject_id: "empty-label-50" }]);
  });

  it("retains an empty label marker when a newly eligible track races its guarded delete", async () => {
    await db.execute(`insert into projection_repairs
      (projection, subject_type, subject_id, source_epoch, source_version)
      values ('artist_qualification', 'label', 'raced-label', 1, 'label-1')`);
    let raced = false;
    const racingClient = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        const deletesEmptyLabel = statements.some((statement) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          return (
            sql.includes("delete from projection_repairs") && sql.includes("tracks_label_id_idx")
          );
        });
        if (!raced && deletesEmptyLabel) {
          raced = true;
          await db.batch([
            {
              args: [],
              sql: `insert into tracks (track_id, label_id) values ('raced-track', 'raced-label')`,
            },
            {
              args: [],
              sql: `insert into track_artists (track_id, artist_id)
                values ('raced-track', 'raced-artist')`,
            },
          ]);
        }
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };

    const retained = await advanceProjectionFor(racingClient, {
      action: "repair",
      includeStatus: false,
      limit: 10,
      target: "artist_qualification",
    });
    expect(raced).toBe(true);
    expect(retained).toMatchObject({ complete: false, processed: 0, scheduled: 0 });
    expect(
      (
        await db.execute(`select subject_id from projection_repairs
          where projection = 'artist_qualification' and subject_type = 'label'`)
      ).rows,
    ).toEqual([{ subject_id: "raced-label" }]);
    expect(
      (
        await db.execute(`select subject_id from projection_repairs
          where projection = 'artist_qualification' and subject_type = 'track'`)
      ).rows,
    ).toEqual([]);

    const resumed = await advanceProjectionFor(db, {
      action: "repair",
      includeStatus: false,
      limit: 10,
      target: "artist_qualification",
    });
    expect(resumed).toMatchObject({ complete: false, processed: 1, scheduled: 1 });
    expect(
      (
        await db.execute(`select subject_type, subject_id from projection_repairs
          where projection = 'artist_qualification' order by subject_type, subject_id`)
      ).rows,
    ).toEqual([{ subject_id: "raced-track", subject_type: "track" }]);
  });

  it("finishes a nonempty label fanout before consuming its implicit visited track markers", async () => {
    await db.execute(`insert into projection_repairs
      (projection, subject_type, subject_id, source_epoch, source_version)
      values ('artist_qualification', 'label', 'wide-label', 1, 'label-1')`);
    for (let index = 0; index < 3; index += 1) {
      await db.execute({
        args: [`wide-track-${index}`, "wide-label"],
        sql: `insert into tracks (track_id, label_id) values (?, ?)`,
      });
      await db.execute({
        args: [`wide-track-${index}`, `wide-artist-${index}`],
        sql: `insert into track_artists (track_id, artist_id) values (?, ?)`,
      });
    }

    const first = await advanceProjectionFor(db, {
      action: "repair",
      includeStatus: false,
      limit: 2,
      target: "artist_qualification",
    });
    expect(first).toMatchObject({ complete: false, processed: 2, scheduled: 2 });
    expect(
      (
        await db.execute(`select subject_type, count(*) as count from projection_repairs
          where projection = 'artist_qualification' group by subject_type order by subject_type`)
      ).rows,
    ).toEqual([
      { count: 1, subject_type: "label" },
      { count: 2, subject_type: "track" },
    ]);

    const second = await advanceProjectionFor(db, {
      action: "repair",
      includeStatus: false,
      limit: 2,
      target: "artist_qualification",
    });
    expect(second).toMatchObject({ complete: false, processed: 1, scheduled: 1 });
    expect(
      (
        await db.execute(`select subject_type, subject_id from projection_repairs
          where projection = 'artist_qualification' order by subject_type, subject_id`)
      ).rows,
    ).toEqual([
      { subject_id: "wide-track-0", subject_type: "track" },
      { subject_id: "wide-track-1", subject_type: "track" },
      { subject_id: "wide-track-2", subject_type: "track" },
    ]);
  });

  it("atomically rejects an open when readiness changes before the conditional write", async () => {
    let raced = false;
    const racingClient = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        const first = statements[0];
        const firstSql = typeof first === "string" ? first : first?.sql;
        if (!raced && firstSql?.includes("select ?, 'true'")) {
          raced = true;
          await db.execute(`insert into due_work
            (work_kind, subject_type, subject_id, state)
            values ('source-repair', 'track', 'raced', 'repair')`);
        }
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };

    await expect(
      setProjectionCutoverFor(racingClient, { enabled: true, target: "track_due_work" }),
    ).rejects.toThrow(/not converged/);
    expect(
      (await db.execute(`select value from settings where key = 'track_work_due_cutover_enabled'`))
        .rows,
    ).toHaveLength(0);
  });

  it("rejects track and crawl audit evidence after mutation debt is drained", async () => {
    await db.execute(`insert into due_work
      (work_kind, subject_type, subject_id, state)
      values ('source-repair', 'track', 'after-audit', 'repair')`);
    await db.batch(
      [
        {
          args: [],
          sql: `delete from due_work where work_kind = 'source-repair'
            and subject_id = 'after-audit'`,
        },
        advanceProjectionFenceStatement(TRACK_DUE_AUDIT_FENCE_KEY),
      ],
      "write",
    );
    const trackStatus = await getProjectionStatusFor(db);
    expect(trackStatus.projections.trackDueWork.repairs.total.count).toBe(0);
    expect(trackStatus.readyToOpen.trackDueWork).toBe(false);
    await expect(
      setProjectionCutoverFor(db, { enabled: true, target: "track_due_work" }),
    ).rejects.toThrow(/not converged/);

    await db.execute(
      `insert into crawl_due_work (node_id, state) values ('after-audit', 'repair')`,
    );
    await db.batch(
      [
        { args: [], sql: `delete from crawl_due_work where node_id = 'after-audit'` },
        advanceProjectionFenceStatement(CRAWL_DUE_AUDIT_FENCE_KEY),
      ],
      "write",
    );
    const crawlStatus = await getProjectionStatusFor(db);
    expect(crawlStatus.projections.crawlDueWork.repairs.total.count).toBe(0);
    expect(crawlStatus.readyToOpen.crawlDueWork).toBe(false);
    await expect(
      setProjectionCutoverFor(db, { enabled: true, target: "crawl_due_work" }),
    ).rejects.toThrow(/not converged/);
  });

  it("rejects structurally valid JSON that fails the runtime anchor completeness rules", async () => {
    await db.execute({
      args: [TRACKS_HUB_PAGE_SIZE],
      sql: `update public_aggregate_state set default_track_total = ? where scope = 'tracks'`,
    });
    await db.execute({
      args: [
        JSON.stringify([{ id: "wrong-page", key: "2026-01-01", page: 3 }]),
        TRACKS_HUB_ANCHOR_ADDRESS.hub,
      ],
      sql: `update hub_page_anchors set anchors_json = ? where hub = ?`,
    });

    const status = await getProjectionStatusFor(db);
    expect(status.projections.publicAggregates.anchorsReady).toBe(false);
    expect(status.readyToOpen.publicProjections).toBe(false);
    await expect(
      setProjectionCutoverFor(db, { enabled: true, target: "public_projections" }),
    ).rejects.toThrow(/not converged/);
  });

  it("atomically revalidates published anchors after the public preflight read", async () => {
    let raced = false;
    const racingClient = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        const first = statements[0];
        const firstSql = typeof first === "string" ? first : first?.sql;
        if (!raced && firstSql?.includes("select ?, 'true'")) {
          raced = true;
          await db.execute({
            args: [TRACKS_HUB_ANCHOR_ADDRESS.hub],
            sql: `update hub_page_anchors set anchors_json = '{}'
              where hub = ?`,
          });
        }
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };

    await expect(
      setProjectionCutoverFor(racingClient, {
        enabled: true,
        target: "public_projections",
      }),
    ).rejects.toThrow(/not converged/);
    expect(
      (
        await db.execute(
          `select value from settings where key = 'public_projection_cutover_enabled'`,
        )
      ).rows,
    ).toHaveLength(0);
  });

  it("produces exact public aggregate proof one row per audit call", async () => {
    await db.execute({
      args: [PROJECTION_AUDIT_SETTING_KEYS.public_aggregates],
      sql: `delete from settings where key = ?`,
    });
    await db.executeMultiple(`
      insert into tracks (track_id, release_date, key) values
        ('a', '2024-01-01', 'Am'), ('b', '2025-01-01', 'Dm');
      insert into public_aggregate_membership (track_id, release_date_bucket, key_bucket) values
        ('a', '2024', 'Am'), ('b', '2025', 'Dm');
      insert into public_aggregate_counts (aggregate_kind, bucket, track_count) values
        ('key', 'Am', 1), ('key', 'Dm', 1),
        ('release_date_bucket', '2024', 1), ('release_date_bucket', '2025', 1);
      update public_aggregate_state set default_track_total = 2 where scope = 'tracks';
    `);

    let complete = false;
    for (let step = 0; step < 20 && !complete; step += 1) {
      const result = await advanceProjectionAudit(db, "public_aggregates", 1);
      expect(result.processed).toBeLessThanOrEqual(1);
      complete = result.complete;
      if (complete) {
        expect(result.matched).toBe(true);
      }
    }
    expect(complete).toBe(true);
  });

  it("invalidates legacy artist evidence and audits past missing entities and dangling edges", async () => {
    await db.execute({
      args: [PROJECTION_AUDIT_SETTING_KEYS.artist_qualification],
      sql: `update settings set value = json_set(value,
        '$.version', 4, '$.complete', 1, '$.matched', 0) where key = ?`,
    });
    await db.executeMultiple(`
      insert into tracks (track_id) values ('orphan-edge-track'), ('valid-later-track');
      insert into track_artists (track_id, artist_id) values
        ('orphan-edge-track', 'orphan-artist'),
        ('missing-track', 'orphan-mid'),
        ('valid-later-track', 'orphan-z');
      insert into findings (track_id) values ('orphan-edge-track'), ('valid-later-track');
      insert into artist_qualification_contributions
        (track_id, artist_id, certified_contribution, enabled_credit_half_units)
        values
          ('orphan-edge-track', 'orphan-artist', 1, 0),
          ('valid-later-track', 'orphan-z', 1, 0);
      insert into artist_qualification
        (artist_id, certified_finding_count, enabled_credit_half_units, is_qualified)
        values ('orphan-artist', 1, 0, 1), ('orphan-z', 1, 0, 1);
    `);

    let complete = false;
    for (let step = 0; step < 24 && !complete; step += 1) {
      const result = await advanceProjectionAudit(db, "artist_qualification", 1);
      expect(result.processed).toBeLessThanOrEqual(1);
      complete = result.complete;
      if (complete) {
        expect(result.matched).toBe(true);
      }
    }
    expect(complete).toBe(true);
  });

  it("resumes both anchor source phases without gaps across duplicate dates and NULLs", async () => {
    const expected = [
      ["dated-z", "2026-01-01"],
      ["dated-a", "2026-01-01"],
      ["dated-mid", "2025-01-01"],
      ["dated-low", "2024-01-01"],
      ["null-z", null],
      ["null-a", null],
    ] as const;
    for (const [id, releaseDate] of expected) {
      await db.execute({
        args: [id, releaseDate],
        sql: `insert into tracks (track_id, release_date) values (?, ?)`,
      });
    }

    let cursor: TrackAnchorSourceCursor = { id: null, key: null, phase: "non_null" };
    const actual: [string, null | string][] = [];
    const phases: string[] = [];
    for (let step = 0; step < 5; step += 1) {
      const page = await readTrackAnchorSourcePage(db, cursor, 2);
      actual.push(
        ...page.rows.map((row): [string, null | string] => [row.track_id, row.release_date]),
      );
      phases.push(page.cursor.phase);
      cursor = JSON.parse(JSON.stringify(page.cursor)) as typeof cursor;
      if (page.complete) {
        break;
      }
    }
    expect(actual).toEqual(expected);
    expect(phases).toContain("non_null");
    expect(phases).toContain("null");
  });

  async function seedPublicAggregateMembers(generation: string, trackIds: string[]) {
    for (const trackId of trackIds) {
      await db.execute({
        args: [trackId],
        sql: `insert into tracks (track_id, release_date) values (?, '2026-01-01')`,
      });
    }
    await db.executeMultiple(`
      insert into public_aggregate_membership
        (track_id, release_date_bucket, key_bucket, generation, source_version, updated_at)
        select track_id, '2026', null, 'live', '["2026-01-01",null]', '2026-01-01T00:00:00.000Z'
        from tracks;
      insert into public_aggregate_counts
        (aggregate_kind, bucket, track_count, generation, source_version, updated_at)
        values ('release_date_bucket', '2026', ${trackIds.length}, 'live', '["2026-01-01",null]',
          '2026-01-01T00:00:00.000Z');
      update public_aggregate_state
        set default_track_total = ${trackIds.length}, projected_entry_count = ${trackIds.length},
            generation = '${generation}', release_hub_order_epoch = 1
        where scope = 'tracks';
      update settings set value = '${generation}:2026-01-01'
        where key = '${PUBLIC_AGGREGATE_DURATION_GENERATION_KEY}';
      delete from hub_page_anchor_validity;
      delete from hub_page_anchors;
      create table repair_log (subject_id text not null);
      create trigger repair_log_insert after insert on projection_repairs
        when new.projection = 'public_aggregates'
        begin insert into repair_log (subject_id) values (new.subject_id); end;
      create trigger repair_log_update after update on projection_repairs
        when new.projection = 'public_aggregates'
        begin insert into repair_log (subject_id) values (new.subject_id); end;
    `);
  }

  async function settingRows(key: string) {
    return (await db.execute({ args: [key], sql: `select value from settings where key = ?` }))
      .rows;
  }

  async function aggregateTotals() {
    return (
      await db.execute(`select default_track_total as total, release_hub_order_epoch as epoch
        from public_aggregate_state where scope = 'tracks'`)
    ).rows[0];
  }

  async function repairUntilComplete(client: Pick<Client, "batch" | "execute">, steps: number) {
    for (let step = 0; step < steps; step += 1) {
      const result = await advanceProjectionFor(client, {
        action: "repair",
        includeStatus: false,
        limit: 2,
        target: "public_aggregates",
      });
      if (result.complete) {
        return true;
      }
    }
    return false;
  }

  async function expectPublishedAnchorsSettled(generation: string, total: number) {
    expect((await getProjectionStatusFor(db)).projections.publicAggregates.anchorsReady).toBe(true);
    expect(
      await readCurrentProjectedTrackHubAnchors(
        db,
        TRACKS_HUB_ANCHOR_ADDRESS,
        TRACKS_HUB_PAGE_SIZE,
      ),
    ).toMatchObject({ total });
    expect(await settingRows("projection_public_anchor_mismatch_repair_v1")).toHaveLength(0);
    expect(await settingRows(`projection_restart_public_anchors_v1:${generation}`)).toHaveLength(0);
    expect(await settingRows("projection_rebuild_public_anchors_v1")).toHaveLength(0);
  }

  it("queues a public aggregate repair when an out-of-band delete leaves the anchor total stale", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await seedPublicAggregateMembers("pruned", [
      "pruned-1",
      "pruned-2",
      "pruned-3",
      "pruned-4",
      "pruned-5",
    ]);
    const repair = () =>
      advanceProjectionFor(db, {
        action: "repair",
        includeStatus: false,
        limit: 2,
        target: "public_aggregates",
      });

    expect((await repair()).complete).toBe(false);
    expect(await settingRows("projection_rebuild_public_anchors_v1")).toHaveLength(1);
    await db.execute(`delete from tracks where track_id = 'pruned-1'`);

    let queued = false;
    for (let step = 0; step < 8 && !queued; step += 1) {
      expect((await repair()).complete).toBe(false);
      queued =
        (await db.execute(`select subject_id from projection_repairs`)).rows[0]?.subject_id ===
        "pruned-1";
    }
    expect(queued).toBe(true);
    expect(await aggregateTotals()).toMatchObject({ epoch: 1, total: 5 });
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown)).toEqual([
      {
        event: "public-anchor.rebuild-count-mismatch",
        generation: "pruned",
        orderEpoch: 1,
        processed: 4,
        repaired: false,
        total: 5,
      },
    ]);

    expect((await repair()).complete).toBe(false);
    expect((await db.execute(`select 1 from projection_repairs`)).rows).toHaveLength(0);
    expect(await aggregateTotals()).toMatchObject({ epoch: 2, total: 4 });

    expect(await repairUntilComplete(db, 30)).toBe(true);
    await expectPublishedAnchorsSettled("pruned", 4);
    warn.mockRestore();
  });

  it("scans stale membership in bounded keyset pages and queues each stale row exactly once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await seedPublicAggregateMembers(
      "paged",
      Array.from({ length: 9 }, (_, index) => `paged-${index + 1}`),
    );
    await db.execute(`delete from tracks where track_id in ('paged-2', 'paged-5', 'paged-9')`);

    const cursors = new Set<string>();
    let complete = false;
    for (let step = 0; step < 60 && !complete; step += 1) {
      const result = await advanceProjectionFor(db, {
        action: "repair",
        includeStatus: false,
        limit: 2,
        target: "public_aggregates",
      });
      expect(result.processed).toBeLessThanOrEqual(4);
      const round = (await settingRows("projection_public_anchor_mismatch_repair_v1"))[0]?.value;
      if (typeof round === "string") {
        const parsed = JSON.parse(round) as { cursor: null | string; phase: string };
        if (parsed.phase === "scanning" && parsed.cursor !== null) {
          cursors.add(parsed.cursor);
        }
      }
      complete = result.complete;
    }

    expect(complete).toBe(true);
    expect([...cursors].sort()).toEqual(["paged-2", "paged-4", "paged-6", "paged-8"]);
    expect(
      (await db.execute(`select subject_id from repair_log order by subject_id`)).rows.map(
        (row) => row.subject_id,
      ),
    ).toEqual(["paged-2", "paged-5", "paged-9"]);
    expect(await aggregateTotals()).toMatchObject({ total: 6 });
    await expectPublishedAnchorsSettled("paged", 6);
    warn.mockRestore();
  });

  it("resumes an interrupted stale-membership scan from its durable cursor", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await seedPublicAggregateMembers(
      "interrupted",
      Array.from({ length: 5 }, (_, index) => `interrupted-${index + 1}`),
    );
    await db.execute(`delete from tracks where track_id in ('interrupted-1', 'interrupted-4')`);
    let interruptions = 0;
    const flaky: Pick<Client, "batch" | "execute"> = {
      batch: (async (statements: InStatement[], mode?: "deferred" | "read" | "write") => {
        const first = statements[0];
        const expected = typeof first === "object" ? first.args : undefined;
        if (
          interruptions === 0 &&
          Array.isArray(expected) &&
          expected[1] === "projection_public_anchor_mismatch_repair_v1" &&
          typeof expected[2] === "string" &&
          (JSON.parse(expected[2]) as { cursor: null | string }).cursor === "interrupted-2"
        ) {
          interruptions += 1;
          throw new Error("simulated scan interruption");
        }
        return db.batch(statements, mode);
      }) as Client["batch"],
      execute: db.execute.bind(db),
    };

    let failure: unknown;
    for (let step = 0; step < 20 && failure === undefined; step += 1) {
      try {
        await advanceProjectionFor(flaky, {
          action: "repair",
          includeStatus: false,
          limit: 2,
          target: "public_aggregates",
        });
      } catch (error) {
        failure = error;
      }
    }
    expect(failure).toMatchObject({ message: "simulated scan interruption" });
    const round = (await settingRows("projection_public_anchor_mismatch_repair_v1"))[0]?.value;
    expect(typeof round === "string" ? (JSON.parse(round) as unknown) : round).toMatchObject({
      cursor: "interrupted-2",
      phase: "scanning",
      queued: 1,
    });
    expect((await db.execute(`select subject_id from repair_log`)).rows).toHaveLength(1);

    expect(await repairUntilComplete(flaky, 30)).toBe(true);
    expect(
      (await db.execute(`select subject_id from repair_log order by subject_id`)).rows.map(
        (row) => row.subject_id,
      ),
    ).toEqual(["interrupted-1", "interrupted-4"]);
    await expectPublishedAnchorsSettled("interrupted", 3);
    warn.mockRestore();
  });

  it("raises one typed count mismatch per advance once a repaired walk still disagrees", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await db.executeMultiple(`
      insert into tracks (track_id, release_date) values
        ('persistent-a', '2026-01-01'), ('persistent-b', '2026-01-01');
      update public_aggregate_state set generation = 'persistent',
        default_track_total = 3, release_hub_order_epoch = 1 where scope = 'tracks';
    `);

    let failure: unknown;
    let advances = 0;
    for (; advances < 20 && failure === undefined; advances += 1) {
      try {
        expect((await advancePublicAnchors(db, 2)).complete).toBe(false);
      } catch (error) {
        failure = error;
      }
    }
    expect(advances).toBeGreaterThan(4);
    expect(failure).toBeInstanceOf(PublicAnchorRebuildCountMismatchError);
    expect(failure).toMatchObject({
      generation: "persistent",
      orderEpoch: 1,
      processed: 2,
      total: 3,
    });
    expect(
      warn.mock.calls.map(([line]) => (JSON.parse(String(line)) as { repaired: boolean }).repaired),
    ).toEqual([false, true]);

    const persisted = await db.execute(`select key, value from settings
      where key like 'projection_%public_anchor%' order by key`);
    for (let repeat = 0; repeat < 2; repeat += 1) {
      await expect(advancePublicAnchors(db, 2)).rejects.toBeInstanceOf(
        PublicAnchorRebuildCountMismatchError,
      );
    }
    expect(
      (
        await db.execute(`select key, value from settings
          where key like 'projection_%public_anchor%' order by key`)
      ).rows,
    ).toEqual(persisted.rows);
    expect(warn).toHaveBeenCalledTimes(2);
    expect((await db.execute(`select 1 from projection_repairs`)).rows).toHaveLength(0);
    warn.mockRestore();
  });

  it("ignores and clears a mismatch round left by an older generation", async () => {
    await db.executeMultiple(`
      insert into tracks (track_id, release_date) values
        ('fresh-a', '2026-01-01'), ('fresh-b', '2026-01-01');
      update public_aggregate_state set generation = 'fresh',
        default_track_total = 2, release_hub_order_epoch = 1 where scope = 'tracks';
    `);
    await db.execute({
      args: [
        "projection_public_anchor_mismatch_repair_v1",
        JSON.stringify({
          cursor: "stale-cursor",
          generation: "older",
          orderEpoch: 1,
          phase: "persistent",
          processed: 7,
          queued: 0,
          repaired: true,
          version: 1,
        }),
      ],
      sql: `insert into settings (key, value) values (?, ?)`,
    });

    let complete = false;
    for (let step = 0; step < 10 && !complete; step += 1) {
      complete = (await advancePublicAnchors(db, 10)).complete;
    }

    expect(complete).toBe(true);
    expect(
      (
        await db.execute(`select generation from hub_page_anchor_validity
          where hub = '${TRACKS_HUB_ANCHOR_ADDRESS.hub}'`)
      ).rows[0]?.generation,
    ).toBe("fresh");
    expect(await settingRows("projection_public_anchor_mismatch_repair_v1")).toHaveLength(0);
    expect((await db.execute(`select 1 from projection_repairs`)).rows).toHaveLength(0);
  });

  it("persists anchor audit phase and absolute position across the NULL boundary", async () => {
    const datedIds = Array.from(
      { length: TRACKS_HUB_PAGE_SIZE + 1 },
      (_, index) => `position-dated-${String(index).padStart(3, "0")}`,
    );
    const nullIds = ["position-null-z", "position-null-m", "position-null-a"];
    for (const id of datedIds) {
      await db.execute({
        args: [id],
        sql: `insert into tracks (track_id, release_date) values (?, '2026-01-01')`,
      });
    }
    for (const id of nullIds) {
      await db.execute({
        args: [id],
        sql: `insert into tracks (track_id, release_date) values (?, null)`,
      });
    }
    const ordered = [...datedIds]
      .sort()
      .reverse()
      .concat([...nullIds].sort().reverse());
    let cursor: null | string = null;
    const boundaries: unknown[][] = [];
    let complete = false;
    for (let step = 0; step < 10 && !complete; step += 1) {
      const page = await readPublicProjectionAuditChunk(db, "aggregate_source_anchors", {
        cursor,
        limit: 17,
      });
      expect(page.scanned).toBeLessThanOrEqual(17);
      boundaries.push(...page.rows);
      cursor = page.cursor === null ? null : JSON.stringify(JSON.parse(page.cursor) as unknown);
      complete = page.complete === true;
    }
    expect(complete).toBe(true);
    expect(boundaries).toEqual([["anchor", ordered.at(TRACKS_HUB_PAGE_SIZE - 1), "2026-01-01", 2]]);
  });

  it("audits every sharded anchor boundary exactly and fences later source mutations", async () => {
    const ids = Array.from(
      { length: TRACKS_HUB_PAGE_SIZE * 2 },
      (_, index) => `audit-${String(index).padStart(3, "0")}`,
    );
    for (const id of ids) {
      await db.batch(
        [
          {
            args: [id],
            sql: `insert into tracks (track_id, release_date, key)
              values (?, '2026-01-01', null)`,
          },
          {
            args: [id],
            sql: `insert into public_aggregate_membership
              (track_id, release_date_bucket, key_bucket) values (?, '2026', null)`,
          },
        ],
        "write",
      );
    }
    await db.execute({
      args: [ids.length],
      sql: `insert into public_aggregate_counts (aggregate_kind, bucket, track_count)
        values ('release_date_bucket', '2026', ?)`,
    });
    await db.execute({
      args: [ids.length, ids.length],
      sql: `update public_aggregate_state
        set default_track_total = ?, projected_entry_count = ? where scope = 'tracks'`,
    });
    const descending = [...ids].sort().reverse();
    const firstBoundary = descending.at(TRACKS_HUB_PAGE_SIZE - 1);
    const secondBoundary = descending.at(TRACKS_HUB_PAGE_SIZE * 2 - 1);
    const changedId = ids.at(0);
    if (firstBoundary === undefined || secondBoundary === undefined || changedId === undefined) {
      throw new Error("anchor audit fixture boundaries are missing");
    }
    const correctAnchors = [
      { id: firstBoundary, key: "2026-01-01", page: 2 },
      { id: secondBoundary, key: "2026-01-01", page: 3 },
    ] satisfies [
      { id: string; key: string; page: number },
      { id: string; key: string; page: number },
    ];
    const writeAnchors = async (anchors: readonly (typeof correctAnchors)[number][]) => {
      await db.execute({
        args: [
          JSON.stringify(anchors),
          TRACKS_HUB_ANCHOR_ADDRESS.hub,
          `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:agg:0000000000`,
        ],
        sql: `update hub_page_anchors set anchors_json = ?
          where hub = ? and clause_hash = ?`,
      });
    };
    const audit = async () => {
      await db.execute({
        args: [PROJECTION_AUDIT_SETTING_KEYS.public_aggregates],
        sql: `delete from settings where key = ?`,
      });
      for (let step = 0; step < 10; step += 1) {
        const result = await advanceProjectionAudit(db, "public_aggregates", 100);
        expect(result.processed).toBeLessThanOrEqual(100);
        if (result.complete) {
          return result;
        }
      }
      throw new Error("public anchor audit did not complete");
    };

    const invalidDocuments: (typeof correctAnchors)[number][][] = [
      [{ ...correctAnchors[0], id: "wrong-id" }, correctAnchors[1]],
      [{ ...correctAnchors[0], key: "wrong-key" }, correctAnchors[1]],
      [
        { id: secondBoundary, key: "2026-01-01", page: 2 },
        { id: firstBoundary, key: "2026-01-01", page: 3 },
      ],
    ];
    for (const anchors of invalidDocuments) {
      await writeAnchors(anchors);
      expect(await audit()).toMatchObject({ complete: true, matched: false });
    }

    await writeAnchors(correctAnchors);
    expect(await audit()).toMatchObject({ complete: true, matched: true });

    await db.execute({
      args: [changedId],
      sql: `update tracks set key = 'Dm' where track_id = ?`,
    });
    await db.execute({
      args: [changedId],
      sql: `update public_aggregate_membership set key_bucket = 'Dm' where track_id = ?`,
    });
    await db.execute(`insert into public_aggregate_counts
      (aggregate_kind, bucket, track_count) values ('key', 'Dm', 1)`);
    await db.execute(`update public_aggregate_state
      set source_epoch = 1, aggregate_epoch = 1 where scope = 'tracks'`);

    const status = await getProjectionStatusFor(db);
    expect(status.projections.publicAggregates.convergence.epochMatched).toBe(true);
    expect(status.projections.publicAggregates.convergence.digestMatched).toBe(false);
    expect(status.readyToOpen.publicProjections).toBe(false);
    await expect(
      setProjectionCutoverFor(db, { enabled: true, target: "public_projections" }),
    ).rejects.toThrow(/not converged/);
  });

  it("does not start anchors while aggregate epoch or repair debt is outstanding", async () => {
    await db.execute(`update public_aggregate_state
      set generation = 'blocked', release_hub_order_epoch = 1,
          source_epoch = 2, aggregate_epoch = 1
      where scope = 'tracks'`);

    expect(await advancePublicAnchors(db, 10)).toEqual({ complete: false, processed: 0 });
    expect(
      (
        await db.execute(`select 1 from settings
          where key = 'projection_rebuild_public_anchors_v1'`)
      ).rows,
    ).toHaveLength(0);

    await db.execute(`update public_aggregate_state
      set aggregate_epoch = source_epoch where scope = 'tracks'`);
    await db.execute(`insert into projection_repairs
      (projection, subject_type, subject_id, source_epoch, source_version)
      values ('public_aggregates', 'track', 'blocked-track', 2, 'repair')`);

    expect(await advancePublicAnchors(db, 10)).toEqual({ complete: false, processed: 0 });
    expect(
      (
        await db.execute(`select 1 from hub_page_anchors
          where clause_hash like '%:blocked:%'`)
      ).rows,
    ).toHaveLength(0);
  });

  it("advances invalid public anchors through the bounded repair action", async () => {
    await db.execute(`update public_aggregate_state
      set generation = 'maintenance', release_hub_order_epoch = 1,
          source_epoch = 1, aggregate_epoch = 1
      where scope = 'tracks'`);
    await db.execute({
      args: [`maintenance:2026-01-01`, PUBLIC_AGGREGATE_DURATION_GENERATION_KEY],
      sql: "update settings set value = ? where key = ?",
    });

    let complete = false;
    let totalProcessed = 0;
    for (let step = 0; step < 6 && !complete; step += 1) {
      const result = await advanceProjectionFor(db, {
        action: "repair",
        limit: 500,
        target: "public_aggregates",
      });
      expect(result.processed).toBeLessThanOrEqual(100);
      totalProcessed += result.processed;
      complete = result.complete;
      if (!complete) {
        expect(result.status.projections.publicAggregates.anchorsReady || step < 1).toBe(true);
      }
    }

    expect(complete).toBe(true);
    expect(totalProcessed).toBeGreaterThan(0);
    expect(
      await readCurrentProjectedTrackHubAnchors(
        db,
        TRACKS_HUB_ANCHOR_ADDRESS,
        TRACKS_HUB_PAGE_SIZE,
      ),
    ).toMatchObject({ anchors: [], total: 0 });
    expect(
      (
        await db.execute(`select generation from hub_page_anchor_validity
          where hub = '${TRACKS_HUB_ANCHOR_ADDRESS.hub}'`)
      ).rows[0]?.generation,
    ).toBe("maintenance");
  });

  it("publishes anchors between useful key-only public repair pages", async () => {
    await db.executeMultiple(`
      insert into tracks (track_id, release_date, key) values
        ('key-only-a', '2026-01-01', null),
        ('key-only-b', '2026-01-01', null);
      insert into public_aggregate_membership
        (track_id, release_date_bucket, key_bucket, generation, source_version, updated_at) values
        ('key-only-a', '2026', null, 'live', '["2026-01-01",null]', '2026-01-01T00:00:00.000Z'),
        ('key-only-b', '2026', null, 'live', '["2026-01-01",null]', '2026-01-01T00:00:00.000Z');
      insert into public_aggregate_counts
        (aggregate_kind, bucket, track_count, generation, source_version, updated_at)
        values ('release_date_bucket', '2026', 2, 'live', '["2026-01-01",null]', '2026-01-01T00:00:00.000Z');
      update public_aggregate_state
        set default_track_total = 2, projected_entry_count = 2,
            generation = 'key-only', release_hub_order_epoch = 1
        where scope = 'tracks';
      delete from hub_page_anchor_validity;
      delete from hub_page_anchors;
    `);

    for (const [step, mutation] of [
      ["key-only-a", "Am"],
      ["key-only-b", "Dm"],
      ["key-only-a", "Em"],
    ].entries()) {
      const [trackId, key] = mutation;
      if (trackId === undefined || key === undefined) {
        throw new Error("key-only anchor mutation is incomplete");
      }
      await db.batch(
        [
          {
            args: [key, trackId],
            sql: `update tracks set key = ? where track_id = ?`,
          },
          ...markPublicTrackSourceChangedStatements(
            trackId,
            publicTrackSourceVersion({ key, releaseDate: "2026-01-01" }),
            { now: "2026-01-10T00:00:00.000Z" },
          ),
        ],
        "write",
      );

      const result = await advanceProjectionFor(db, {
        action: "repair",
        includeStatus: false,
        limit: 1,
        target: "public_aggregates",
      });
      expect(result.processed).toBeGreaterThan(0);
      if (step < 2) {
        expect(result.processed).toBeGreaterThan(1);
      }
      expect(
        (
          await db.execute(`select release_hub_order_epoch as epoch
            from public_aggregate_state where scope = 'tracks'`)
        ).rows[0]?.epoch,
      ).toBe(1);
      if (step === 1) {
        expect(
          (
            await db.execute({
              args: ["projection_rebuild_public_anchors_v1"],
              sql: `select 1 from settings where key = ?`,
            })
          ).rows,
        ).toHaveLength(1);
      }
    }

    expect(
      (
        await db.execute({
          args: [TRACKS_HUB_ANCHOR_ADDRESS.hub, TRACKS_HUB_ANCHOR_ADDRESS.clauseHash],
          sql: `select generation, order_epoch from hub_page_anchor_validity
            where hub = ? and clause_hash = ?`,
        })
      ).rows[0],
    ).toMatchObject({ generation: "key-only", order_epoch: 1 });
  });

  it("does not publish anchors when repair debt arrives at the terminal write", async () => {
    await db.execute(`update public_aggregate_state
      set generation = 'raced', release_hub_order_epoch = 1,
          source_epoch = 1, aggregate_epoch = 1
      where scope = 'tracks'`);
    let raced = false;
    const racingClient = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        const publishesValidity = statements.some((statement) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          return sql.includes("insert into hub_page_anchor_validity");
        });
        if (!raced && publishesValidity) {
          raced = true;
          await db.execute(`insert into projection_repairs
            (projection, subject_type, subject_id, source_epoch, source_version)
            values ('public_aggregates', 'track', 'raced-track', 1, 'repair')`);
        }
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };

    expect(await advancePublicAnchors(racingClient, 10)).toEqual({
      complete: false,
      processed: 0,
    });
    expect(raced).toBe(true);
    expect(
      (
        await db.execute({
          args: [TRACKS_HUB_ANCHOR_ADDRESS.hub, TRACKS_HUB_ANCHOR_ADDRESS.clauseHash],
          sql: `select generation from hub_page_anchor_validity
            where hub = ? and clause_hash = ?`,
        })
      ).rows[0]?.generation,
    ).toBe("agg");
    expect(
      (
        await db.execute(`select 1 from hub_page_anchors
          where clause_hash like '%:raced:%'`)
      ).rows,
    ).toHaveLength(0);
  });

  it("does not persist anchor progress when repair debt arrives at an intermediate write", async () => {
    await db.executeMultiple(`
      insert into tracks (track_id, release_date) values ('raced-progress-b', '2026-01-01');
      insert into tracks (track_id, release_date) values ('raced-progress-a', '2025-01-01');
      update public_aggregate_state
        set generation = 'raced-progress', release_hub_order_epoch = 1,
            source_epoch = 1, aggregate_epoch = 1, default_track_total = 2
        where scope = 'tracks';
    `);
    let raced = false;
    const racingClient = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        const persistsProgress = statements.some((statement) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          return sql.includes("insert into settings (key, value)");
        });
        if (!raced && persistsProgress) {
          raced = true;
          await db.execute(`insert into projection_repairs
            (projection, subject_type, subject_id, source_epoch, source_version)
            values ('public_aggregates', 'track', 'raced-progress-track', 1, 'repair')`);
        }
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };

    expect(await advancePublicAnchors(racingClient, 1)).toEqual({
      complete: false,
      processed: 1,
    });
    expect(raced).toBe(true);
    expect(
      (
        await db.execute(`select 1 from settings
          where key = 'projection_rebuild_public_anchors_v1'`)
      ).rows,
    ).toHaveLength(0);
  });

  it("builds scaled anchors in bounded shards and publishes only a complete document", async () => {
    for (let index = 0; index < 20; index += 1) {
      await db.execute({
        args: [
          TRACKS_HUB_ANCHOR_ADDRESS.hub,
          `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:stale:${String(index).padStart(10, "0")}`,
        ],
        sql: `insert into hub_page_anchors (hub, clause_hash, anchors_json)
          values (?, ?, '[]')`,
      });
    }
    for (let index = 0; index < 250; index += 1) {
      const id = `scaled-${String(index).padStart(3, "0")}`;
      await db.execute({
        args: [id, index < 230 ? `2026-${String((index % 12) + 1).padStart(2, "0")}-01` : null],
        sql: `insert into tracks (track_id, release_date) values (?, ?)`,
      });
    }
    await db.execute(`update public_aggregate_state
      set default_track_total = 250, projected_entry_count = 250,
          generation = 'scaled', release_hub_order_epoch = 1
      where scope = 'tracks'`);

    let complete = false;
    let maximumStateBytes = 0;
    let sawNullPhase = false;
    for (let step = 0; step < 50 && !complete; step += 1) {
      const result = await advancePublicAnchors(db, 7);
      expect(result.processed).toBeLessThanOrEqual(7);
      complete = result.complete;
      const state = await db.execute(
        `select length(value) as bytes, json_extract(value, '$.phase') as phase from settings
          where key = 'projection_rebuild_public_anchors_v1'`,
      );
      maximumStateBytes = Math.max(maximumStateBytes, Number(state.rows[0]?.bytes ?? 0));
      sawNullPhase ||= state.rows[0]?.phase === "null";
      if (!complete) {
        const validityCount = Number(
          (
            await db.execute(`select count(*) as total from hub_page_anchor_validity
              where generation = 'scaled'`)
          ).rows[0]?.total ?? 0,
        );
        if (validityCount > 0) {
          expect(
            await readCurrentProjectedTrackHubAnchors(
              db,
              TRACKS_HUB_ANCHOR_ADDRESS,
              TRACKS_HUB_PAGE_SIZE,
            ),
          ).toBeDefined();
        }
      }
    }
    expect(complete).toBe(true);
    expect(sawNullPhase).toBe(true);
    expect(maximumStateBytes).toBeLessThan(512);
    const shardStats = (
      await db.execute(`select count(*) as total, max(length(anchors_json)) as maximum_bytes
        from hub_page_anchors where clause_hash like '%:scaled:%'`)
    ).rows[0];
    expect(Number(shardStats?.total)).toBeGreaterThan(1);
    expect(Number(shardStats?.maximum_bytes)).toBeLessThan(512);
    expect(
      Number(
        (
          await db.execute({
            args: [
              TRACKS_HUB_ANCHOR_ADDRESS.hub,
              `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:stale:%`,
            ],
            sql: `select count(*) as total from hub_page_anchors
              where hub = ? and clause_hash like ?`,
          })
        ).rows[0]?.total ?? -1,
      ),
    ).toBe(0);
    expect(
      Number(
        (
          await db.execute({
            args: [TRACKS_HUB_ANCHOR_ADDRESS.hub, `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:agg:%`],
            sql: `select count(*) as total from hub_page_anchors
              where hub = ? and clause_hash like ?`,
          })
        ).rows[0]?.total ?? 0,
      ),
    ).toBeGreaterThan(0);
    expect(
      (
        await db.execute(`select value from settings
          where key = 'projection_public_anchor_rollback_generation_v1'`)
      ).rows[0]?.value,
    ).toBe("agg");
    const published = await readCurrentProjectedTrackHubAnchors(
      db,
      TRACKS_HUB_ANCHOR_ADDRESS,
      TRACKS_HUB_PAGE_SIZE,
    );
    expect(published).toMatchObject({ total: 250 });
    expect(published?.anchors.map((anchor) => anchor.page)).toEqual(
      Array.from({ length: Math.floor(250 / TRACKS_HUB_PAGE_SIZE) }, (_, index) => index + 2),
    );
  });

  it("does not let a stale generation cleanup delete a new publication or overwrite its cursor", async () => {
    await db.execute(`update public_aggregate_state
      set generation = 'cleanup-g1', release_hub_order_epoch = 1 where scope = 'tracks'`);
    expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 0 });

    let publishedG2 = false;
    let cleanupG2: unknown;
    const staleCleanupClient = {
      batch: db.batch.bind(db),
      execute: async (statement: InStatement) => {
        const sql = typeof statement === "string" ? statement : statement.sql;
        if (!publishedG2 && sql.includes("select clause_hash from hub_page_anchors")) {
          publishedG2 = true;
          await db.execute(`update public_aggregate_state
            set generation = 'cleanup-g2', release_hub_order_epoch = 2 where scope = 'tracks'`);
          expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 0 });
          cleanupG2 = (
            await db.execute(`select value from settings
              where key = 'projection_cleanup_public_anchor_generations_v1'`)
          ).rows[0]?.value;
          expect(cleanupG2).toBeTypeOf("string");
        }
        return db.execute(statement);
      },
    };

    const staleResult = await advancePublicAnchors(staleCleanupClient, 100);
    expect(staleResult.complete).toBe(false);
    expect(staleResult.processed).toBeGreaterThan(0);
    expect(publishedG2).toBe(true);
    expect(
      (
        await db.execute(`select value from settings
          where key = 'projection_cleanup_public_anchor_generations_v1'`)
      ).rows[0]?.value,
    ).toBe(cleanupG2);
    for (const generation of ["cleanup-g1", "cleanup-g2"]) {
      expect(
        (
          await db.execute({
            args: [
              TRACKS_HUB_ANCHOR_ADDRESS.hub,
              `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:${generation}:%`,
            ],
            sql: `select 1 from hub_page_anchors where hub = ? and clause_hash like ?`,
          })
        ).rows,
      ).toHaveLength(1);
    }
    expect(
      await readCurrentProjectedTrackHubAnchors(
        db,
        TRACKS_HUB_ANCHOR_ADDRESS,
        TRACKS_HUB_PAGE_SIZE,
      ),
    ).toMatchObject({ anchors: [], total: 0 });
  });

  it("does not let stale terminal cleanup remove a newer generation cleanup cursor", async () => {
    await db.execute(`update public_aggregate_state
      set generation = 'terminal-g1', release_hub_order_epoch = 1 where scope = 'tracks'`);
    expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 0 });
    const terminalCleanup = JSON.stringify({
      currentGeneration: "terminal-g1",
      cursor: `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:\ufffe`,
      rollbackGeneration: "agg",
      version: 1,
    });
    await db.execute({
      args: [terminalCleanup],
      sql: `update settings set value = ?
        where key = 'projection_cleanup_public_anchor_generations_v1'`,
    });

    let publishedG2 = false;
    let cleanupG2: unknown;
    const staleCleanupClient = {
      batch: db.batch.bind(db),
      execute: async (statement: InStatement) => {
        const sql = typeof statement === "string" ? statement : statement.sql;
        const firstArg =
          typeof statement === "string" || !Array.isArray(statement.args)
            ? undefined
            : statement.args[0];
        if (
          !publishedG2 &&
          firstArg === "projection_cleanup_public_anchor_generations_v1" &&
          sql.includes("delete from settings where key = ? and value = ?")
        ) {
          publishedG2 = true;
          await db.execute(`update public_aggregate_state
            set generation = 'terminal-g2', release_hub_order_epoch = 2 where scope = 'tracks'`);
          expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 0 });
          cleanupG2 = (
            await db.execute(`select value from settings
              where key = 'projection_cleanup_public_anchor_generations_v1'`)
          ).rows[0]?.value;
          expect(cleanupG2).toBeTypeOf("string");
        }
        return db.execute(statement);
      },
    };

    expect(await advancePublicAnchors(staleCleanupClient, 100)).toEqual({
      complete: false,
      processed: 0,
    });
    expect(publishedG2).toBe(true);
    expect(
      (
        await db.execute(`select value from settings
          where key = 'projection_cleanup_public_anchor_generations_v1'`)
      ).rows[0]?.value,
    ).toBe(cleanupG2);
    for (const generation of ["terminal-g1", "terminal-g2"]) {
      expect(
        (
          await db.execute({
            args: [
              TRACKS_HUB_ANCHOR_ADDRESS.hub,
              `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:${generation}:%`,
            ],
            sql: `select 1 from hub_page_anchors where hub = ? and clause_hash like ?`,
          })
        ).rows,
      ).toHaveLength(1);
    }
  });

  it("does not let a malformed cleanup reset overwrite a concurrently replaced cursor", async () => {
    await db.execute(`update public_aggregate_state
      set generation = 'malformed-cleanup', release_hub_order_epoch = 1 where scope = 'tracks'`);
    expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 0 });
    await db.execute(`update settings set value = 'malformed'
      where key = 'projection_cleanup_public_anchor_generations_v1'`);
    const replacement = JSON.stringify({
      currentGeneration: "malformed-cleanup",
      cursor: `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:replacement`,
      rollbackGeneration: "agg",
      version: 1,
    });
    let replaced = false;
    const staleCleanupClient = {
      batch: db.batch.bind(db),
      execute: async (statement: InStatement) => {
        const sql = typeof statement === "string" ? statement : statement.sql;
        if (!replaced && sql.includes("select clause_hash from hub_page_anchors")) {
          replaced = true;
          await db.execute({
            args: [replacement],
            sql: `update settings set value = ?
              where key = 'projection_cleanup_public_anchor_generations_v1'`,
          });
        }
        return db.execute(statement);
      },
    };

    const result = await advancePublicAnchors(staleCleanupClient, 100);
    expect(result.complete).toBe(false);
    expect(result.processed).toBeGreaterThan(0);
    expect(replaced).toBe(true);
    expect(
      (
        await db.execute(`select value from settings
          where key = 'projection_cleanup_public_anchor_generations_v1'`)
      ).rows[0]?.value,
    ).toBe(replacement);
  });

  it("cleans same-generation shards before publishing a smaller anchor document", async () => {
    for (let index = 0; index < 250; index += 1) {
      await db.execute({
        args: [`shrink-${String(index).padStart(3, "0")}`, "2026-01-01"],
        sql: `insert into tracks (track_id, release_date) values (?, ?)`,
      });
    }
    await db.execute(`update public_aggregate_state
      set default_track_total = 250, projected_entry_count = 250,
          generation = 'same-generation', release_hub_order_epoch = 1
      where scope = 'tracks'`);
    await db.execute({
      args: [`same-generation:2026-01-01`, PUBLIC_AGGREGATE_DURATION_GENERATION_KEY],
      sql: "update settings set value = ? where key = ?",
    });

    let complete = false;
    for (let step = 0; step < 10 && !complete; step += 1) {
      const result = await advancePublicAnchors(db, 100);
      expect(result.processed).toBeLessThanOrEqual(100);
      complete = result.complete;
    }
    expect(complete).toBe(true);

    await db.execute(`delete from tracks where track_id >= 'shrink-199'`);
    await db.execute(`update public_aggregate_state
      set default_track_total = 199, projected_entry_count = 199,
          release_hub_order_epoch = 2
      where scope = 'tracks'`);

    complete = false;
    for (let step = 0; step < 20 && !complete; step += 1) {
      const result = await advanceProjectionFor(db, {
        action: "repair",
        includeStatus: false,
        limit: 500,
        target: "public_aggregates",
      });
      expect(result.processed).toBeLessThanOrEqual(100);
      if (step === 0) {
        expect(result.processed).toBe(3);
      }
      complete = result.complete;
    }
    expect(complete).toBe(true);
    const published = await readCurrentProjectedTrackHubAnchors(
      db,
      TRACKS_HUB_ANCHOR_ADDRESS,
      TRACKS_HUB_PAGE_SIZE,
    );
    expect(published).toMatchObject({ total: 199 });
    expect(published?.anchors.map((anchor) => anchor.page)).toEqual(
      Array.from({ length: Math.floor(199 / TRACKS_HUB_PAGE_SIZE) }, (_, index) => index + 2),
    );
    expect(
      Number(
        (
          await db.execute(`select count(*) as total from hub_page_anchors
            where clause_hash like '%:same-generation:%'`)
        ).rows[0]?.total ?? -1,
      ),
    ).toBe(2);
    expect(
      (
        await db.execute(`select value from settings
          where key = 'projection_public_anchor_rollback_generation_v1'`)
      ).rows[0]?.value,
    ).toBe("agg");
    expect(
      Number(
        (
          await db.execute(`select count(*) as total from hub_page_anchors
            where clause_hash like '%:agg:%'`)
        ).rows[0]?.total ?? 0,
      ),
    ).toBeGreaterThan(0);
  });

  it("cleans interrupted same-generation shards when a new order epoch has an empty corpus", async () => {
    for (let index = 0; index < 250; index += 1) {
      await db.execute({
        args: [`empty-${String(index).padStart(3, "0")}`, "2026-01-01"],
        sql: `insert into tracks (track_id, release_date) values (?, ?)`,
      });
    }
    await db.execute(`update public_aggregate_state
      set default_track_total = 250, projected_entry_count = 250,
          generation = 'interrupted', release_hub_order_epoch = 1
      where scope = 'tracks'`);

    expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 100 });
    expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 100 });

    await db.execute(`delete from tracks`);
    await db.execute(`update public_aggregate_state
      set default_track_total = 0, projected_entry_count = 0,
          release_hub_order_epoch = 2
      where scope = 'tracks'`);

    let complete = false;
    for (let step = 0; step < 10 && !complete; step += 1) {
      const result = await advancePublicAnchors(db, 100);
      expect(result.processed).toBeLessThanOrEqual(100);
      if (step === 0) {
        expect(result.processed).toBe(2);
      }
      complete = result.complete;
    }
    expect(complete).toBe(true);
    expect(
      await readCurrentProjectedTrackHubAnchors(
        db,
        TRACKS_HUB_ANCHOR_ADDRESS,
        TRACKS_HUB_PAGE_SIZE,
      ),
    ).toMatchObject({ anchors: [], total: 0 });
  });

  it("recovers invalid shards even when publication already names the current order epoch", async () => {
    for (let index = 0; index < 250; index += 1) {
      await db.execute({
        args: [`published-shrink-${String(index).padStart(3, "0")}`, "2026-01-01"],
        sql: `insert into tracks (track_id, release_date) values (?, ?)`,
      });
    }
    await db.execute(`update public_aggregate_state
      set default_track_total = 250, projected_entry_count = 250,
          generation = 'published-shrink', release_hub_order_epoch = 1
      where scope = 'tracks'`);
    let complete = false;
    for (let step = 0; step < 10 && !complete; step += 1) {
      complete = (await advancePublicAnchors(db, 100)).complete;
    }
    expect(complete).toBe(true);
    await db.execute(`delete from tracks where track_id >= 'published-shrink-199'`);
    await db.execute(`update public_aggregate_state
      set default_track_total = 199, projected_entry_count = 199,
          release_hub_order_epoch = 2 where scope = 'tracks'`);
    await db.execute(`update hub_page_anchor_validity set order_epoch = 2
      where generation = 'published-shrink'`);
    expect(
      await readCurrentProjectedTrackHubAnchors(
        db,
        TRACKS_HUB_ANCHOR_ADDRESS,
        TRACKS_HUB_PAGE_SIZE,
      ),
    ).toBeUndefined();
    complete = false;
    for (let step = 0; step < 20 && !complete; step += 1) {
      const result = await advancePublicAnchors(db, 100);
      expect(result.processed).toBeLessThanOrEqual(100);
      complete = result.complete;
    }
    expect(complete).toBe(true);
    expect(
      await readCurrentProjectedTrackHubAnchors(
        db,
        TRACKS_HUB_ANCHOR_ADDRESS,
        TRACKS_HUB_PAGE_SIZE,
      ),
    ).toMatchObject({ total: 199 });
  });

  it("does not acquire stale cleanup authority after a newer same-generation publication", async () => {
    await db.execute(`update hub_page_anchors set anchors_json = '{}'`);
    let republished = false;
    const staleClient = {
      batch: db.batch.bind(db),
      execute: async (statement: InStatement) => {
        const sql = typeof statement === "string" ? statement : statement.sql;
        const firstArg =
          typeof statement === "string" || !Array.isArray(statement.args)
            ? undefined
            : statement.args[0];
        if (
          !republished &&
          sql.includes("select value from settings where key = ? limit 1") &&
          firstArg === "projection_restart_public_anchors_v1:agg"
        ) {
          republished = true;
          let complete = false;
          for (let step = 0; step < 6 && !complete; step += 1) {
            complete = (await advancePublicAnchors(db, 100)).complete;
          }
          expect(complete).toBe(true);
          expect(
            await readCurrentProjectedTrackHubAnchors(
              db,
              TRACKS_HUB_ANCHOR_ADDRESS,
              TRACKS_HUB_PAGE_SIZE,
            ),
          ).toMatchObject({ anchors: [], total: 0 });
        }
        return db.execute(statement);
      },
    };

    expect(await advancePublicAnchors(staleClient, 100)).toEqual({
      complete: false,
      processed: 0,
    });
    expect(republished).toBe(true);
    expect(
      await readCurrentProjectedTrackHubAnchors(
        db,
        TRACKS_HUB_ANCHOR_ADDRESS,
        TRACKS_HUB_PAGE_SIZE,
      ),
    ).toMatchObject({ anchors: [], total: 0 });
    expect(
      (
        await db.execute(`select 1 from settings
          where key = 'projection_restart_public_anchors_v1:agg'`)
      ).rows,
    ).toHaveLength(0);
  });

  it("does not let a suspended real builder publish while same-generation cleanup owns the fence", async () => {
    await db.executeMultiple(`
      delete from hub_page_anchor_validity;
      delete from hub_page_anchors;
      delete from settings where key like 'projection_%public_anchor%';
    `);
    let releaseBuilder: (() => void) | undefined;
    const builderRelease = new Promise<void>((resolve) => {
      releaseBuilder = resolve;
    });
    let reportBuilderReady: (() => void) | undefined;
    const builderReady = new Promise<void>((resolve) => {
      reportBuilderReady = resolve;
    });
    let builderPaused = false;
    const builderClient = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        const publishesValidity = statements.some((statement) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          return sql.includes("insert into hub_page_anchor_validity");
        });
        if (!builderPaused && publishesValidity) {
          builderPaused = true;
          reportBuilderReady?.();
          await builderRelease;
        }
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };
    const builder = advancePublicAnchors(builderClient, 100);
    await builderReady;
    expect(builderPaused).toBe(true);

    await db.execute({
      args: [TRACKS_HUB_ANCHOR_ADDRESS.hub, TRACKS_HUB_ANCHOR_ADDRESS.clauseHash],
      sql: `insert into hub_page_anchor_validity
        (hub, clause_hash, anchor_format_version, order_epoch, generation)
        values (?, ?, 1, 0, 'agg')`,
    });
    await db.execute({
      args: [
        TRACKS_HUB_ANCHOR_ADDRESS.hub,
        `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:agg:0000000000`,
      ],
      sql: `insert into hub_page_anchors (hub, clause_hash, anchors_json)
        values (?, ?, '{}')`,
    });

    let releasedAtCleanupBatch = false;
    const cleanupClient = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        const deletesShards = statements.some((statement) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          return sql.includes("delete from hub_page_anchors where hub = ?");
        });
        if (!releasedAtCleanupBatch && deletesShards) {
          releasedAtCleanupBatch = true;
          releaseBuilder?.();
          expect(await builder).toEqual({ complete: false, processed: 0 });
          expect(
            (
              await db.execute(`select anchors_json from hub_page_anchors
                where clause_hash = '${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:agg:0000000000'`)
            ).rows[0]?.anchors_json,
          ).toBe("{}");
        }
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };

    expect(await advancePublicAnchors(cleanupClient, 100)).toEqual({
      complete: false,
      processed: 1,
    });
    expect(releasedAtCleanupBatch).toBe(true);
    let complete = false;
    for (let step = 0; step < 6 && !complete; step += 1) {
      complete = (await advancePublicAnchors(db, 100)).complete;
    }
    expect(complete).toBe(true);
    expect(
      await readCurrentProjectedTrackHubAnchors(
        db,
        TRACKS_HUB_ANCHOR_ADDRESS,
        TRACKS_HUB_PAGE_SIZE,
      ),
    ).toMatchObject({ anchors: [], total: 0 });
  });

  it("does not let a delayed nonterminal cleanup delete recreated same-generation shards", async () => {
    const total = TRACKS_HUB_PAGE_SIZE * 3 + 1;
    for (let index = 0; index < total; index += 1) {
      await db.execute({
        args: [`cleanup-race-${String(index).padStart(3, "0")}`, "2026-01-01"],
        sql: `insert into tracks (track_id, release_date) values (?, ?)`,
      });
    }
    await db.execute({
      args: [total, total],
      sql: `update public_aggregate_state
        set default_track_total = ?, projected_entry_count = ?,
            generation = 'agg', release_hub_order_epoch = 0
        where scope = 'tracks'`,
    });
    await db.execute(`delete from hub_page_anchor_validity`);
    await db.execute({
      args: [
        JSON.stringify({
          cursorId: null,
          cursorKey: null,
          firstId: null,
          generation: "agg",
          orderEpoch: 1,
          phase: "non_null",
          processed: 0,
          revision: "interrupted-build",
          shard: 0,
          version: 3,
        }),
      ],
      sql: `insert into settings (key, value)
        values ('projection_rebuild_public_anchors_v1', ?)`,
    });
    let raced = false;
    let rebuiltProgress: unknown;
    const delayedCleanupClient = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        const deletesShards = statements.some((statement) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          return sql.includes("delete from hub_page_anchors where hub = ?");
        });
        if (!raced && deletesShards) {
          raced = true;
          expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 1 });
          expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 0 });
          expect(await advancePublicAnchors(db, 100)).toEqual({
            complete: false,
            processed: 100,
          });
          rebuiltProgress = (
            await db.execute(`select value from settings
              where key = 'projection_rebuild_public_anchors_v1'`)
          ).rows[0]?.value;
          expect(rebuiltProgress).toBeTypeOf("string");
        }
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };

    expect(await advancePublicAnchors(delayedCleanupClient, 1)).toEqual({
      complete: false,
      processed: 1,
    });
    expect(raced).toBe(true);
    expect(
      (
        await db.execute(`select value from settings
          where key = 'projection_rebuild_public_anchors_v1'`)
      ).rows[0]?.value,
    ).toBe(rebuiltProgress);
    expect(
      (
        await db.execute(`select 1 from hub_page_anchors
          where clause_hash = '${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:agg:0000000000'`)
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await db.execute(`select 1 from settings
          where key = 'projection_restart_public_anchors_v1:agg'`)
      ).rows,
    ).toHaveLength(0);
  });

  it("does not let delayed terminal cleanup delete a newer same-generation publication", async () => {
    await db.execute(`update hub_page_anchors set anchors_json = '{}'`);
    expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 1 });

    let raced = false;
    const delayedCleanupClient = {
      batch: async (statements: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
        const deletesValidity = statements.some((statement) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          return sql.includes("delete from hub_page_anchor_validity");
        });
        if (!raced && deletesValidity) {
          raced = true;
          expect(await advancePublicAnchors(db, 100)).toEqual({ complete: false, processed: 0 });
          let complete = false;
          for (let step = 0; step < 5 && !complete; step += 1) {
            complete = (await advancePublicAnchors(db, 100)).complete;
          }
          expect(complete).toBe(true);
          expect(
            await readCurrentProjectedTrackHubAnchors(
              db,
              TRACKS_HUB_ANCHOR_ADDRESS,
              TRACKS_HUB_PAGE_SIZE,
            ),
          ).toMatchObject({ anchors: [], total: 0 });
        }
        return db.batch(statements, mode);
      },
      execute: db.execute.bind(db),
    };

    expect(await advancePublicAnchors(delayedCleanupClient, 100)).toEqual({
      complete: false,
      processed: 0,
    });
    expect(raced).toBe(true);
    expect(
      await readCurrentProjectedTrackHubAnchors(
        db,
        TRACKS_HUB_ANCHOR_ADDRESS,
        TRACKS_HUB_PAGE_SIZE,
      ),
    ).toMatchObject({ anchors: [], total: 0 });
  });

  it("rejects every malformed anchor-build field and restarts partial shards in bounded pages", async () => {
    await db.execute(`delete from hub_page_anchor_validity`);
    await db.execute(`delete from hub_page_anchors`);
    const validState = {
      cursorId: null,
      cursorKey: null,
      firstId: null,
      generation: "agg",
      orderEpoch: 0,
      phase: "non_null",
      processed: 0,
      revision: "valid-rebuild",
      shard: 0,
      version: 3,
    };
    const malformedStates: unknown[] = [
      { ...validState, extra: true },
      { ...validState, cursorId: 1 },
      { ...validState, cursorKey: 1 },
      { ...validState, firstId: 1 },
      { ...validState, generation: "" },
      { ...validState, orderEpoch: "0" },
      { ...validState, processed: "0" },
      { ...validState, revision: "" },
      { ...validState, shard: "0" },
      { ...validState, phase: "bad" },
      { ...validState, phase: "null" },
      { ...validState, version: 1 },
      { ...validState, version: 2 },
      { ...validState, version: 4 },
      { ...validState, cursorId: "cursor" },
      {
        ...validState,
        cursorId: "cursor",
        firstId: "first",
        processed: 1,
        shard: 0,
      },
    ];
    for (const malformed of malformedStates) {
      await db.execute({
        args: [JSON.stringify(malformed)],
        sql: `insert into settings (key, value)
          values ('projection_rebuild_public_anchors_v1', ?)
          on conflict(key) do update set value = excluded.value`,
      });
      expect(await advancePublicAnchors(db, 2)).toEqual({ complete: false, processed: 0 });
      expect(
        (
          await db.execute(`select 1 from settings
            where key = 'projection_rebuild_public_anchors_v1'`)
        ).rows,
      ).toHaveLength(0);
    }

    for (let index = 0; index < 3; index += 1) {
      await db.execute({
        args: [
          TRACKS_HUB_ANCHOR_ADDRESS.hub,
          `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:agg:${String(index).padStart(10, "0")}`,
        ],
        sql: `insert into hub_page_anchors (hub, clause_hash, anchors_json)
          values (?, ?, '[{"id":"partial","key":null,"page":2}]')`,
      });
    }
    await db.execute({
      args: [JSON.stringify({ ...validState, processed: 1, shard: 2 })],
      sql: `insert into settings (key, value)
        values ('projection_rebuild_public_anchors_v1', ?)`,
    });
    expect(await advancePublicAnchors(db, 2)).toEqual({ complete: false, processed: 2 });
    expect(await advancePublicAnchors(db, 2)).toEqual({ complete: false, processed: 1 });
    expect(await advancePublicAnchors(db, 2)).toEqual({ complete: false, processed: 0 });
    expect(
      Number(
        (
          await db.execute({
            args: [TRACKS_HUB_ANCHOR_ADDRESS.hub, `${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}:agg:%`],
            sql: `select count(*) as total from hub_page_anchors
              where hub = ? and clause_hash like ?`,
          })
        ).rows[0]?.total ?? -1,
      ),
    ).toBe(0);

    let complete = false;
    for (let step = 0; step < 5 && !complete; step += 1) {
      const result = await advancePublicAnchors(db, 2);
      expect(result.processed).toBeLessThanOrEqual(2);
      complete = result.complete;
    }
    expect(complete).toBe(true);
    expect(
      await readCurrentProjectedTrackHubAnchors(
        db,
        TRACKS_HUB_ANCHOR_ADDRESS,
        TRACKS_HUB_PAGE_SIZE,
      ),
    ).toMatchObject({ anchors: [], total: 0 });
  });
});
