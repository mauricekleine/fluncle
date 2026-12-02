import { type Client, type InStatement, type ResultSet } from "@libsql/client";
import {
  getRequestScopedDatabaseClient,
  getRequestScopedSettingsMemo,
  runWithDatabaseRequestScope,
} from "../../src/lib/server/database-request-scope";
import { TRACK_WORK_DUE_CUTOVER_ENABLED_KEY } from "../../src/lib/server/due-work-cutover";
import { createIntegrationDb } from "../../src/lib/server/integration-db";
import { listTrackWork } from "../../src/lib/server/track-work";
import { type PerformanceStatement } from "./registry";

export const ANCHOR_WORKLIST_TABLES = ["labels", "tracks", "findings"] as const;

export async function anchorWorklistSchema(): Promise<string[]> {
  const db = await createIntegrationDb();
  try {
    const { rows } = await db.execute({
      args: [...ANCHOR_WORKLIST_TABLES],
      sql: `select sql from sqlite_schema
            where tbl_name in (?, ?, ?) and type in ('table', 'index') and sql is not null
            order by rowid`,
    });
    return rows.map(({ sql }) => {
      if (typeof sql !== "string") {
        throw new Error("Anchor worklist migration schema returned a non-text statement");
      }
      return sql.replace(/^CREATE (TABLE|(?:UNIQUE )?INDEX) /i, "CREATE $1 IF NOT EXISTS ");
    });
  } finally {
    db.close();
  }
}

export const ANCHOR_WORKLIST_SEED = [
  `insert or ignore into labels (id, name, slug, seed_state, created_at, updated_at)
   select id, name, id, seed_state, '2026-01-01', '2026-01-01' from perf_labels`,
  `insert or ignore into tracks
     (track_id, title, artists_json, isrc, duration_ms, label_id, source_audio_key,
      source_audio_rejected, capture_priority, bpm, analyzed_from, source_audio_failures,
      dismissed_at, duplicate_of_track_id, has_isrc, has_embedding, nearest_finding_score,
      spotify_anchor_attempted_at, spotify_anchor_attempts, spotify_uri, is_catalogue)
   select id, title, artists_json, isrc, duration_ms, label_id, source_audio_key,
      source_audio_rejected, capture_priority, bpm, analyzed_from, coalesce(source_audio_failures, 0),
      dismissed_at, duplicate_of_track_id, has_isrc, has_embedding, nearest_finding_score,
      spotify_anchor_attempted_at, spotify_anchor_attempts, spotify_uri, is_catalogue
   from perf_tracks`,
  `insert or ignore into findings (track_id, log_id, added_at)
   select track_id, log_id, added_at from perf_findings`,
] as const;

export async function captureAnchorWorklist(
  limit: number,
): Promise<{ locked: PerformanceStatement; unforced: PerformanceStatement }> {
  const captured: PerformanceStatement[] = [];
  await runWithDatabaseRequestScope(async () => {
    const client = {
      async execute(statement: InStatement): Promise<ResultSet> {
        if (typeof statement === "string" || !Array.isArray(statement.args)) {
          throw new Error("Anchor worklist capture requires positional bound SQL");
        }
        captured.push({ args: statement.args, sql: statement.sql });
        return {
          columnTypes: [],
          columns: [],
          lastInsertRowid: undefined,
          rows: [],
          rowsAffected: 0,
          toJSON: () => ({}),
        };
      },
    } satisfies Pick<Client, "execute">;
    await getRequestScopedDatabaseClient("primary", async () => client as Client);
    getRequestScopedSettingsMemo()?.set(
      TRACK_WORK_DUE_CUTOVER_ENABLED_KEY,
      Promise.resolve("false"),
    );
    await listTrackWork({ kind: "anchor", limit, scope: "catalogue" });
  });

  const [locked] = captured;
  if (!locked || captured.length !== 1) {
    throw new Error(`Expected one bound anchor worklist statement, got ${captured.length}`);
  }
  const lock = /\s+indexed\s+by\s+tracks_anchor_order_idx\b/i;
  const unforcedSql = locked.sql.replace(lock, "");
  if (unforcedSql === locked.sql || /\bindexed\s+by\b/i.test(unforcedSql)) {
    throw new Error("Expected the anchor worklist selector to lock tracks_anchor_order_idx once");
  }
  return { locked, unforced: { ...locked, sql: unforcedSql } };
}
