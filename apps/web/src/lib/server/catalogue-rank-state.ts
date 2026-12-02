import { createHash } from "node:crypto";
import { type Client, type InStatement } from "@libsql/client";

import { readQualifiedArtistIds } from "./public-projection-cutover";

type RankStateClient = Pick<Client, "execute">;

const RANK_LOGIC_VERSION = "v6";

export const CATALOGUE_RANK_MATERIAL_REVISION_KEY = "catalogue_rank_material_revision";
const CATALOGUE_RANK_MATERIAL_REVISION_INITIAL = "initial";

export function rankCorpus(
  findings: number,
  embeddedFindings: number,
  qualifiedArtists: number,
  qualifiedDigest: string,
  materialRevision: string,
): string {
  const materialDigest = createHash("sha256").update(materialRevision).digest("hex").slice(0, 16);
  return `${RANK_LOGIC_VERSION}:${findings}:${embeddedFindings}:${qualifiedArtists}:${qualifiedDigest}:${materialDigest}`;
}

export function catalogueRankCorpusForTrack(corpus: string, hasEmbedding: boolean): string {
  if (hasEmbedding || !corpus.startsWith(`${RANK_LOGIC_VERSION}:`)) {
    return corpus;
  }
  const separator = corpus.lastIndexOf(":");
  return separator < 0 ? corpus : `${corpus.slice(0, separator + 1)}unembedded`;
}

export function catalogueRankMaterialRevisionForFindingStatement(
  trackId: string,
  revision: string,
): Exclude<InStatement, string> {
  return {
    args: [CATALOGUE_RANK_MATERIAL_REVISION_KEY, revision, trackId],
    sql: `insert into settings (key, value)
      select ?, ? where changes() > 0
        and exists (select 1 from findings where track_id = ?)
      on conflict(key) do update set value = excluded.value`,
  };
}

export function qualifiedArtistsDigest(sortedArtistIds: readonly string[]): string {
  return createHash("sha256").update(sortedArtistIds.join("\n")).digest("hex").slice(0, 16);
}

const FINDING_QUALIFIED_ARTISTS_SQL = `select distinct ta.artist_id as artist_id
      from findings f
      cross join track_artists ta on ta.track_id = f.track_id`;

const WEIGHTED_QUALIFIED_ARTISTS_SQL = `select ta.artist_id as artist_id
      from labels l
      join tracks t on t.label_id = l.id
      join track_artists ta on ta.track_id = t.track_id
      where l.seed_state = 'enabled'
      group by ta.artist_id
      having sum(case when ta.role = 'remixer' then 0.5 else 1.0 end) >= 3`;

export const QUALIFIED_ARTISTS_SQL = `select artist_id from (${FINDING_QUALIFIED_ARTISTS_SQL})
      union
      select artist_id from (${WEIGHTED_QUALIFIED_ARTISTS_SQL})`;

export type CatalogueRankState = {
  corpus: string;
  embeddedFindings: number;
  findings: number;
};

export const CATALOGUE_RANK_STATE_KEY = "catalogue_rank_state_cache";

export function parseCatalogueRankState(value: string | undefined): CatalogueRankState | undefined {
  if (value === undefined) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(value) as Partial<CatalogueRankState>;
    return typeof parsed.corpus === "string" &&
      Number.isSafeInteger(parsed.embeddedFindings) &&
      Number(parsed.embeddedFindings) >= 0 &&
      Number.isSafeInteger(parsed.findings) &&
      Number(parsed.findings) >= 0
      ? {
          corpus: parsed.corpus,
          embeddedFindings: Number(parsed.embeddedFindings),
          findings: Number(parsed.findings),
        }
      : undefined;
  } catch {
    return undefined;
  }
}

type LiveCatalogueRankState = CatalogueRankState & { qualifiedArtistIds: readonly string[] };

async function readLiveCatalogueRankState(db: RankStateClient): Promise<LiveCatalogueRankState> {
  const countResult = await db.execute({
    args: [CATALOGUE_RANK_MATERIAL_REVISION_KEY],

    sql: `select
            (select count(*) from findings) as findings,
            (select count(*) from findings cross join tracks ft on ft.track_id = findings.track_id
             where ft.has_embedding = 1) as embedded,
            coalesce((select value from settings where key = ?),
              '${CATALOGUE_RANK_MATERIAL_REVISION_INITIAL}') as material_revision`,
  });
  const counts = countResult.rows[0] as
    | { embedded: bigint | number; findings: bigint | number; material_revision: string }
    | undefined;
  const findings = Number(counts?.findings ?? 0);
  const embeddedFindings = Number(counts?.embedded ?? 0);
  const qualifiedArtistIds = await readQualifiedArtistIds(db, QUALIFIED_ARTISTS_SQL);
  const materialRevision = counts?.material_revision ?? CATALOGUE_RANK_MATERIAL_REVISION_INITIAL;

  return {
    corpus: rankCorpus(
      findings,
      embeddedFindings,
      qualifiedArtistIds.length,
      qualifiedArtistsDigest(qualifiedArtistIds),
      materialRevision,
    ),
    embeddedFindings,
    findings,
    qualifiedArtistIds,
  };
}

export async function refreshCatalogueRankState(
  client: RankStateClient,
): Promise<LiveCatalogueRankState> {
  const state = await readLiveCatalogueRankState(client);
  await client.execute({
    args: [
      CATALOGUE_RANK_STATE_KEY,
      JSON.stringify({
        corpus: state.corpus,
        embeddedFindings: state.embeddedFindings,
        findings: state.findings,
      }),
    ],
    sql: `insert into settings (key, value) values (?, ?)
      on conflict(key) do update set value = excluded.value`,
  });
  return state;
}

export async function refreshCatalogueRankCorpus(client: RankStateClient): Promise<string> {
  return (await refreshCatalogueRankState(client)).corpus;
}
