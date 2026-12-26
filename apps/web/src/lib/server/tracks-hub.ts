import { type CatalogueTrackListItem, type SearchFilters } from "@fluncle/contracts/orpc";
import { type Client } from "@libsql/client";
import { parseArtistsJson } from "./artists";
import { listedArtistWhere } from "../artist-visibility";
import { getRequestScopedValue } from "./database-request-scope";
import { getDb, typedRows } from "./db";
import {
  type FreshCatalogueItem,
  type FreshFinding,
  LEAD_ARTIST_JOIN,
  LEAD_ARTIST_SELECT,
  type LeadArtistRow,
  leadArtistAvatarUrl,
} from "./fresh";
import {
  type HubOrderedPageShape,
  type HubPageAnchor,
  type HubProjectedPageStart,
  hubAnchorExtractionQuery,
  hubClauseHash,
  hubClauseSetKey,
  hubCorpusFingerprint,
  hubOffsetPageQuery,
  hubPageAnchorsFromRows,
  hubSeekPageQuery,
  hubSeekPageQueryFromAnchor,
  isShallowHubPage,
  loadPersistedHubPageAnchors,
  persistHubPageAnchors,
  persistedAnchorDecision,
  scheduleHubPageAnchorRefresh,
} from "./hub-page-anchors";
import { type CatalogueHubNumberedPage, CatalogueHubPageOutOfRangeError } from "./labels";
import {
  readProjectedAggregateBuckets,
  readProjectedDefaultTrackTotal,
  readProjectedTrackHubPageStart,
} from "./public-projection-cutover";
import {
  type Clause,
  compileFilters,
  resolveFilterEntities,
  type ResolvedFilterEntities,
} from "./search";
import { logPageUrl } from "../fluncle-links";
import { bestAlbumCoverUrl } from "../media";
import { hasTrackPageIdentity, trackPageUrl } from "../track-page";
import { hasPreviewSource } from "../track-preview";
import { fold } from "./track-match";
import { releasedByTodaySql, releaseTodayUtc, validReleaseDateSql } from "./release-day";
import { TRACK_SELECT, toPublicTrackListItem, toTrackListItem, type TrackRow } from "./tracks";
import { type SearchStyle } from "../search-styles";
import { sonicSeedFlag } from "./sonic-seed";
import { rankTrackIdsByProbe, resolveStyleProbe } from "./style-probe";
import { publicTrackWhere } from "../../db/public-track-visibility";

export const TRACKS_HUB_PAGE_SIZE = 48;

const YEAR_FILTER_OFFSET_PAGES = 96;

export const TRACKS_HUB_ORDER_BY = "tracks.release_date desc, tracks.track_id desc";

const PUBLIC_VISIBILITY_CLAUSE: Clause = {
  args: [],
  sql: publicTrackWhere("tracks"),
};

export type TracksHubFilters = Pick<
  SearchFilters,
  "bpmMax" | "bpmMin" | "key" | "label" | "yearMax" | "yearMin"
> & {
  certified?: boolean;
  galaxy?: string;
  sound?: string;
};

export type TracksHubArtistLink = { name: string; slug?: string };

export type TracksHubEntry =
  | {
      artistLinks: TracksHubArtistLink[];
      finding: FreshFinding;
      kind: "finding";
      releaseDate: string;
    }
  | {
      artistLinks: TracksHubArtistLink[];
      kind: "catalogue";
      label?: string;
      labelSlug?: string;
      releaseDate: string;
      similar?: boolean;
      track: FreshCatalogueItem;
    };

export type TracksHubYearLaneEntry = { page: number; year: string };

type TracksHubRow = LeadArtistRow &
  TrackRow & {
    artist_slugs_json: string | null;

    certified: number;
    sonic_seed?: number | null;
  };

function galaxyClause(slug: string): Clause {
  return {
    args: [slug],
    sql: `findings.galaxy_id = (
            select id from galaxies where slug = ? and name is not null and retired_at is null
          )`,
  };
}

export async function resolveTracksHubEntities(
  filters: TracksHubFilters,
): Promise<ResolvedFilterEntities> {
  return resolveFilterEntities(filters);
}

export function tracksHubClauses(
  filters: TracksHubFilters,
  resolved: ResolvedFilterEntities = {},
  today?: string,
): Clause[] {
  const clauses = [PUBLIC_VISIBILITY_CLAUSE, ...compileFilters(filters, resolved)];

  if (today !== undefined) {
    clauses.push({ args: [today], sql: releasedByTodaySql("tracks.release_date") });
  }

  if (filters.galaxy) {
    clauses.push(galaxyClause(filters.galaxy));
  }

  if (filters.certified === true) {
    clauses.push({ args: [], sql: `tracks.is_catalogue = 0` });
  } else if (filters.certified === false) {
    clauses.push({ args: [], sql: `tracks.is_catalogue = 1` });
  }

  return clauses;
}

function whereFor(clauses: Clause[]): { args: (number | string)[]; where: string } {
  return {
    args: clauses.flatMap((clause) => clause.args),
    where: clauses.length > 0 ? `where ${clauses.map((clause) => clause.sql).join(" and ")}` : "",
  };
}

function findingsJoinFor(clauses: Clause[]): string {
  return clauses.some(
    (clause) => clause !== PUBLIC_VISIBILITY_CLAUSE && clause.sql.includes("findings."),
  )
    ? "left join findings on findings.track_id = tracks.track_id"
    : "";
}

export function tracksHubSeekClause(anchor: HubPageAnchor, datedOnly = false): Clause {
  if (anchor.key === null) {
    return {
      args: [anchor.id],
      sql: `tracks.release_date is null and tracks.track_id < ?`,
    };
  }

  if (datedOnly) {
    return {
      args: [anchor.key, anchor.id],
      sql: "(tracks.release_date, tracks.track_id) < (?, ?)",
    };
  }

  return {
    args: [anchor.key, anchor.key, anchor.id],
    sql: `(tracks.release_date < ?
           or (tracks.release_date = ? and tracks.track_id < ?)
           or tracks.release_date is null)`,
  };
}

function tracksHubOrderedShape(clauses: Clause[], datedOnly = false): HubOrderedPageShape {
  return {
    clauses,
    from: `tracks ${findingsJoinFor(clauses)}`,
    idExpr: "tracks.track_id",
    keyAlias: "rd",
    keyExpr: "tracks.release_date",
    orderBy: TRACKS_HUB_ORDER_BY,
    pageSize: TRACKS_HUB_PAGE_SIZE,
    projection: "tracks.track_id as track_id",
    seekAfter: (anchor) => tracksHubSeekClause(anchor, datedOnly),
  };
}

export function tracksHubClauseKey(
  filters: TracksHubFilters,
  resolved: ResolvedFilterEntities = {},
): string {
  return hubClauseSetKey(tracksHubClauses(filters, resolved));
}

function tracksHubPersistedClauseHash(): string {
  return hubClauseHash(
    JSON.stringify({
      clauses: hubClauseSetKey([PUBLIC_VISIBILITY_CLAUSE]),
      orderBy: TRACKS_HUB_ORDER_BY,
      pageSize: TRACKS_HUB_PAGE_SIZE,
    }),
  );
}

export const TRACKS_HUB_ANCHOR_ADDRESS = {
  clauseHash: tracksHubPersistedClauseHash(),
  hub: "tracks",
} as const;

const HUB_AGGREGATE_TTL_MS = 60_000;

const HUB_AGGREGATE_CACHE_MAX = 32;

type HubAggregateEntry = { expires: number; value: Promise<unknown> };

const hubAggregateCache = new Map<string, HubAggregateEntry>();

async function memoizedAggregate<T>(key: string, load: () => Promise<T>): Promise<T> {
  const cached = hubAggregateCache.get(key);
  const now = Date.now();

  if (cached && cached.expires > now) {
    return cached.value as Promise<T>;
  }

  const value = load();

  hubAggregateCache.set(key, { expires: now + HUB_AGGREGATE_TTL_MS, value });

  if (hubAggregateCache.size > HUB_AGGREGATE_CACHE_MAX) {
    const oldest = hubAggregateCache.keys().next();

    if (!oldest.done) {
      hubAggregateCache.delete(oldest.value);
    }
  }

  try {
    return await value;
  } catch (error) {
    hubAggregateCache.delete(key);

    throw error;
  }
}

export function resetTracksHubAggregateCache(): void {
  hubAggregateCache.clear();
}

function aggregateKey(kind: string, clauses: Clause[]): string {
  return `${kind}:${hubClauseSetKey(clauses)}`;
}

const ARTIST_SLUGS_SELECT = `(select json_group_array(json_object('name', a.name, 'slug', a.slug))
     from track_artists ta join artists a on a.id = ta.artist_id
     where ta.track_id = tracks.track_id and ${listedArtistWhere("a")}) as artist_slugs_json`;

function parseArtistSlugMap(json: string | null): Map<string, string> {
  const map = new Map<string, string>();

  if (!json) {
    return map;
  }

  try {
    const parsed = JSON.parse(json) as unknown;

    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        const name = (entry as Record<string, unknown>)?.["name"];
        const slug = (entry as Record<string, unknown>)?.["slug"];

        if (typeof name === "string" && typeof slug === "string" && slug) {
          map.set(fold(name), slug);
        }
      }
    }
  } catch {
    return map;
  }

  return map;
}

function toTracksHubEntry(row: TracksHubRow): TracksHubEntry {
  const releaseDate = row.release_date ?? "";
  const artistAvatarUrl = leadArtistAvatarUrl(row);
  const displayArtists = parseArtistsJson(row.artists_json);
  const slugMap = parseArtistSlugMap(row.artist_slugs_json);
  const artistLinks: TracksHubArtistLink[] = displayArtists.map((name) => {
    const slug = slugMap.get(fold(name));

    return slug ? { name, slug } : { name };
  });

  if (row.certified) {
    return {
      artistLinks,
      finding: { ...toPublicTrackListItem(toTrackListItem(row)), artistAvatarUrl },
      kind: "finding",
      releaseDate,
    };
  }

  return {
    artistLinks,
    kind: "catalogue",
    label: row.label ?? undefined,
    labelSlug: row.label_slug ?? undefined,
    releaseDate,
    similar: sonicSeedFlag(row.sonic_seed),
    track: {
      albumImageUrl: bestAlbumCoverUrl({
        imageKey: row.album_image_key,
        imageState: row.album_image_state,
        imageUpdatedAt: row.album_image_updated_at,
        spotifyUrl: row.album_image_url,
      }),
      artistAvatarUrl,
      artists: displayArtists,
      bpm: row.bpm ?? undefined,
      durationMs: row.duration_ms || undefined,
      key: row.key ?? undefined,
      previewable: hasPreviewSource({ isrc: row.isrc, previewUrl: row.preview_url }),
      releaseDate,
      spotifyUrl: row.spotify_url ?? undefined,
      title: row.title,
      trackId: row.track_id,
    },
  };
}

export function toCatalogueTrackListItem(entry: TracksHubEntry): CatalogueTrackListItem {
  if (entry.kind === "finding") {
    const finding = entry.finding;

    return {
      album: finding.album,
      albumSlug: finding.albumSlug,
      artists: finding.artists,
      certified: true,
      coverImageUrl: finding.albumImageUrl,
      label: finding.label,
      labelSlug: finding.labelSlug,
      logId: finding.logId,
      releaseDate: (finding.releaseDate ?? entry.releaseDate) || undefined,
      spotifyUrl: finding.spotifyUrl,
      title: finding.title,
      trackId: finding.trackId,

      ...(finding.logId ? { url: logPageUrl(finding.logId) } : {}),
    };
  }

  return {
    artists: entry.track.artists,
    certified: false,
    label: entry.label,
    labelSlug: entry.labelSlug,
    releaseDate: entry.releaseDate || undefined,
    spotifyUrl: entry.track.spotifyUrl,
    title: entry.track.title,
    trackId: entry.track.trackId,
    ...(hasTrackPageIdentity(entry.track) ? { url: trackPageUrl(entry.track.trackId) } : {}),
  };
}

export function tracksHubCountQuery(
  filters: TracksHubFilters,
  resolved: ResolvedFilterEntities = {},
  today?: string,
): {
  args: (number | string)[];
  sql: string;
} {
  const clauses = tracksHubClauses(filters, resolved, today);
  const { args, where } = whereFor(clauses);

  return {
    args,
    sql: `select count(*) as total
          from tracks
          ${findingsJoinFor(clauses)}
          ${where}`,
  };
}

export function tracksHubIdPageQuery(
  filters: TracksHubFilters,
  limit: number,
  offset: number,
  resolved: ResolvedFilterEntities = {},
  today?: string,
): { args: (number | string)[]; sql: string } {
  const clauses = tracksHubClauses(filters, resolved, today);
  const query = hubOffsetPageQuery(tracksHubOrderedShape(clauses), limit, offset);

  return {
    args: query.args,
    sql: query.sql,
  };
}

export function tracksHubAnchorExtractionQuery(
  filters: TracksHubFilters,
  resolved: ResolvedFilterEntities = {},
  today?: string,
): { args: (number | string)[]; sql: string } {
  return hubAnchorExtractionQuery(
    tracksHubOrderedShape(tracksHubClauses(filters, resolved, today)),
  );
}

export function tracksHubSeekIdPageQuery(
  filters: TracksHubFilters,
  page: number,
  anchors: HubPageAnchor[] | { anchor: HubPageAnchor; offset: number },
  resolved: ResolvedFilterEntities = {},
  today?: string,
): { args: (number | string)[]; remainder: number; sql: string } {
  const shape = tracksHubOrderedShape(
    tracksHubClauses(filters, resolved, today),
    isYearOnlyFilter(filters, resolved),
  );
  const query = Array.isArray(anchors)
    ? hubSeekPageQuery(shape, page, anchors)
    : hubSeekPageQueryFromAnchor(shape, anchors.anchor, anchors.offset);

  return { args: query.args, remainder: query.remainder, sql: query.sql };
}

type ProjectedTracksHubIdQuery = { args: (number | string)[]; sql: string };

export type ProjectedTracksHubIdPageQueries = {
  nullFill?: (remaining: number) => ProjectedTracksHubIdQuery;
  primary: ProjectedTracksHubIdQuery;
};

export function projectedTracksHubIdPageQueries(
  start: HubProjectedPageStart,
  limit: number,
): ProjectedTracksHubIdPageQueries {
  if (start.phase === "null") {
    return {
      primary:
        start.after === null
          ? {
              args: [limit, start.offset],
              sql: `select tracks.track_id as track_id
                from tracks indexed by tracks_release_date_track_id_idx
                where tracks.release_date is null and ${publicTrackWhere("tracks")}
                order by ${TRACKS_HUB_ORDER_BY}
                limit ? offset ?`,
            }
          : {
              args: [start.after.id, limit, start.offset],
              sql: `select tracks.track_id as track_id
                from tracks indexed by tracks_release_date_track_id_idx
                where tracks.release_date is null and tracks.track_id < ?
                  and ${publicTrackWhere("tracks")}
                order by ${TRACKS_HUB_ORDER_BY}
                limit ? offset ?`,
            },
    };
  }

  if (start.after === null) {
    return {
      primary: {
        args: [limit, start.offset],
        sql: `select tracks.track_id as track_id
          from tracks indexed by tracks_release_date_track_id_idx
          where ${publicTrackWhere("tracks")}
          order by ${TRACKS_HUB_ORDER_BY}
          limit ? offset ?`,
      },
    };
  }

  if (start.after.key === null) {
    throw new Error("projected tracks hub page start mixes a NULL row into the non-NULL phase");
  }

  return {
    nullFill: (remaining) => ({
      args: [remaining],
      sql: `select tracks.track_id as track_id
        from tracks indexed by tracks_release_date_track_id_idx
        where tracks.release_date is null and ${publicTrackWhere("tracks")}
        order by ${TRACKS_HUB_ORDER_BY}
        limit ?`,
    }),
    primary: {
      args: [start.after.key, start.after.id, limit, start.offset],
      sql: `select tracks.track_id as track_id
        from tracks indexed by tracks_release_date_track_id_idx
        where (tracks.release_date, tracks.track_id) < (?, ?)
          and ${publicTrackWhere("tracks")}
        order by ${TRACKS_HUB_ORDER_BY}
        limit ? offset ?`,
    },
  };
}

async function readProjectedTracksHubIdPage(
  client: Pick<Client, "execute">,
  start: HubProjectedPageStart,
  limit: number,
): Promise<Awaited<ReturnType<Client["execute"]>>> {
  const queries = projectedTracksHubIdPageQueries(start, limit);
  const primary = await client.execute(queries.primary);
  const remaining = limit - primary.rows.length;

  if (remaining <= 0 || queries.nullFill === undefined) {
    return primary;
  }

  const fill = await client.execute(queries.nullFill(remaining));
  return { ...primary, rows: [...primary.rows, ...fill.rows] };
}

export function tracksHubHydrateQuery(ids: string[]): { args: string[]; sql: string } {
  const placeholders = ids.map(() => "?").join(", ");

  return {
    args: ids,
    sql: `select ${TRACK_SELECT}, ${LEAD_ARTIST_SELECT},
                 (findings.track_id is not null) as certified,
                 ${ARTIST_SLUGS_SELECT}
          from tracks
          left join findings on findings.track_id = tracks.track_id
          ${LEAD_ARTIST_JOIN}
          where tracks.track_id in (${placeholders})
            and ${publicTrackWhere("tracks", "findings")}`,
  };
}

async function countTracksHub(
  filters: TracksHubFilters,
  resolved: ResolvedFilterEntities,
  today?: string,
  futureCount = 0,
): Promise<number> {
  const clauses = tracksHubClauses(filters, resolved, today);
  const query = tracksHubCountQuery(filters, resolved, today);

  return memoizedAggregate(aggregateKey("count", clauses), async () => {
    const db = await getDb();
    if (tracksHubClauses(filters, resolved).length === 1) {
      return (await readDefaultTracksHubTotal(db)) - futureCount;
    }
    const result = await db.execute(query);

    return Number(typedRows<{ total: number }>(result.rows)[0]?.total ?? 0);
  });
}

function isYearOnlyFilter(filters: TracksHubFilters, resolved: ResolvedFilterEntities): boolean {
  const { yearMin, yearMax, ...other } = filters;
  return (
    (yearMin !== undefined || yearMax !== undefined) &&
    tracksHubClauses(other, resolved).length === 1
  );
}

function useTracksHubOffset(
  filters: TracksHubFilters,
  resolved: ResolvedFilterEntities,
  page: number,
): boolean {
  return (
    isShallowHubPage(page, TRACKS_HUB_PAGE_SIZE) ||
    (page <= YEAR_FILTER_OFFSET_PAGES && isYearOnlyFilter(filters, resolved))
  );
}

async function extractTracksHubAnchors(
  filters: TracksHubFilters,
  resolved: ResolvedFilterEntities,
  today?: string,
): Promise<HubPageAnchor[]> {
  const db = await getDb();
  const query = tracksHubAnchorExtractionQuery(filters, resolved, today);
  const result = await db.execute(query);

  return hubPageAnchorsFromRows(
    typedRows<Record<string, unknown>>(result.rows),
    "rd",
    TRACKS_HUB_PAGE_SIZE,
  );
}

async function refreshPersistedTracksHubAnchors(): Promise<void> {
  const db = await getDb();
  const anchorQuery = tracksHubAnchorExtractionQuery({});
  const countQuery = tracksHubCountQuery({});
  const firstQuery = tracksHubIdPageQuery({}, 1, 0);
  const [anchorResult, countResult, firstResult] = await Promise.all([
    db.execute(anchorQuery),
    db.execute(countQuery),
    db.execute(firstQuery),
  ]);
  const anchors = hubPageAnchorsFromRows(
    typedRows<Record<string, unknown>>(anchorResult.rows),
    "rd",
    TRACKS_HUB_PAGE_SIZE,
  );
  const total = Number(typedRows<{ total: number }>(countResult.rows)[0]?.total ?? 0);
  const firstId = typedRows<{ track_id: string }>(firstResult.rows)[0]?.track_id;

  await persistHubPageAnchors(
    TRACKS_HUB_ANCHOR_ADDRESS.hub,
    TRACKS_HUB_ANCHOR_ADDRESS.clauseHash,
    anchors,
    hubCorpusFingerprint(total, firstId),
  );
}

function scheduleTracksHubAnchorRefresh(): void {
  scheduleHubPageAnchorRefresh(
    `${TRACKS_HUB_ANCHOR_ADDRESS.hub}:${TRACKS_HUB_ANCHOR_ADDRESS.clauseHash}`,
    refreshPersistedTracksHubAnchors,
  );
}

function nearestReleasedTracksHubAnchor(
  anchors: HubPageAnchor[],
  logicalRank: number,
  futureCount: number,
  retainedHeadCount: number,
): HubPageAnchor | undefined {
  let anchor: HubPageAnchor | undefined;
  for (const candidate of anchors) {
    const rank = (candidate.page - 1) * TRACKS_HUB_PAGE_SIZE;
    if (
      rank >= futureCount + retainedHeadCount &&
      rank - futureCount <= logicalRank &&
      (!anchor || candidate.page > anchor.page)
    ) {
      anchor = candidate;
    }
  }
  return anchor;
}

export async function listTracksHubPage(
  filters: TracksHubFilters,
  page: number,
  now: Date = new Date(),
): Promise<CatalogueHubNumberedPage<TracksHubEntry>> {
  const db = await getDb();
  const limit = TRACKS_HUB_PAGE_SIZE;
  const boundary = releaseTodayUtc(now);
  const { futureCount, retainedHeadCount } = await releaseHeadCounts(db, boundary);
  const today = futureCount > 0 ? boundary : undefined;

  const resolved = await resolveTracksHubEntities(filters);
  const clauses = tracksHubClauses(filters, resolved, today);
  const unfiltered = tracksHubClauses(filters, resolved).length === 1;
  let total: number;
  let idsResult: Awaited<ReturnType<typeof db.execute>>;

  const logicalRank = (page - 1) * limit;
  const retainedHeadRows = Math.min(limit, Math.max(0, retainedHeadCount - logicalRank));
  const projectedRank = futureCount + Math.max(logicalRank, retainedHeadCount);
  const projectedPage = Math.floor(projectedRank / limit) + 1;
  const projectedSkip = projectedRank % limit;
  const projectedStart = unfiltered
    ? await readProjectedTrackHubPageStart(db, TRACKS_HUB_ANCHOR_ADDRESS, limit, projectedPage)
    : undefined;

  if (projectedStart !== undefined) {
    total = projectedStart.total - futureCount;
    if (page > Math.max(Math.ceil(total / limit), 1)) {
      throw new CatalogueHubPageOutOfRangeError();
    }
    const headResult =
      retainedHeadRows > 0
        ? await db.execute({
            args: [boundary, retainedHeadRows, logicalRank],
            sql: `select tracks.track_id as track_id
            from tracks indexed by tracks_release_date_track_id_idx
            where tracks.release_date > ? and not ${validReleaseDateSql("tracks.release_date")}
              and ${publicTrackWhere("tracks")}
            order by ${TRACKS_HUB_ORDER_BY} limit ? offset ?`,
          })
        : undefined;
    const tailLimit = limit - retainedHeadRows;
    const projectedRows =
      projectedStart.start !== undefined && tailLimit > 0
        ? await readProjectedTracksHubIdPage(db, projectedStart.start, tailLimit + projectedSkip)
        : undefined;
    const baseResult =
      projectedRows ?? headResult ?? (await db.execute(`select track_id from tracks where 0`));
    idsResult = {
      ...baseResult,
      rows: [...(headResult?.rows ?? []), ...(projectedRows?.rows.slice(projectedSkip) ?? [])],
    };
  } else if (useTracksHubOffset(filters, resolved, page)) {
    [total, idsResult] = await Promise.all([
      countTracksHub(filters, resolved, today, futureCount),
      db.execute(tracksHubIdPageQuery(filters, limit, logicalRank, resolved, today)),
    ]);
  } else if (!unfiltered || retainedHeadRows > 0) {
    const anchorsPromise = memoizedAggregate(aggregateKey("anchors", clauses), () =>
      extractTracksHubAnchors(filters, resolved, today),
    );
    const result = await Promise.all([
      countTracksHub(filters, resolved, today, futureCount),
      anchorsPromise,
    ]);
    total = result[0];
    idsResult = await db.execute(
      tracksHubSeekIdPageQuery(filters, page, result[1], resolved, today),
    );
  } else {
    const firstQuery = tracksHubIdPageQuery({}, 1, 0);
    const [unfilteredTotal, stored, firstResult] = await Promise.all([
      countTracksHub(filters, resolved),
      loadPersistedHubPageAnchors(
        TRACKS_HUB_ANCHOR_ADDRESS.hub,
        TRACKS_HUB_ANCHOR_ADDRESS.clauseHash,
      ),
      db.execute(firstQuery),
    ]);
    total = unfilteredTotal - futureCount;
    if (page > Math.max(Math.ceil(total / limit), 1)) {
      throw new CatalogueHubPageOutOfRangeError();
    }
    const firstId = typedRows<{ track_id: string }>(firstResult.rows)[0]?.track_id;
    const decision = persistedAnchorDecision(
      page,
      limit,
      stored,
      hubCorpusFingerprint(unfilteredTotal, firstId),
    );

    if (decision.refresh) {
      scheduleTracksHubAnchorRefresh();
    }

    const anchor =
      decision.mode === "seek" && stored
        ? nearestReleasedTracksHubAnchor(
            stored.anchors,
            logicalRank,
            futureCount,
            retainedHeadCount,
          )
        : undefined;
    idsResult = await db.execute(
      anchor
        ? tracksHubSeekIdPageQuery(
            filters,
            page,
            { anchor, offset: logicalRank - ((anchor.page - 1) * limit - futureCount) },
            resolved,
            today,
          )
        : tracksHubIdPageQuery(filters, limit, logicalRank, resolved, today),
    );
  }

  const ids = typedRows<{ track_id: string }>(idsResult.rows).map((row) => row.track_id);

  if (ids.length === 0 && page > 1) {
    throw new CatalogueHubPageOutOfRangeError();
  }

  const rows: TracksHubRow[] = [];

  if (ids.length > 0) {
    const hydrated = await db.execute(tracksHubHydrateQuery(ids));

    const byId = new Map(typedRows<TracksHubRow>(hydrated.rows).map((row) => [row.track_id, row]));

    for (const id of ids) {
      const row = byId.get(id);

      if (row) {
        rows.push(row);
      }
    }
  }

  return {
    items: rows.map(toTracksHubEntry),
    page,
    pageCount: Math.max(Math.ceil(total / limit), 1),
    total,
  };
}

type ReleaseHeadCounts = { futureCount: number; retainedHeadCount: number };

const RELEASE_HEAD_COUNTS_MEMO = Symbol("fluncle.tracks-hub-release-head-counts");

async function releaseHeadCounts(
  client: Pick<Client, "execute">,
  today: string,
): Promise<ReleaseHeadCounts> {
  const memo = getRequestScopedValue(
    RELEASE_HEAD_COUNTS_MEMO,
    () => new Map<string, Promise<ReleaseHeadCounts>>(),
  );
  const cached = memo?.get(today);
  if (cached !== undefined) {
    return cached;
  }
  const counts = readReleaseHeadCounts(client, today);
  memo?.set(today, counts);
  try {
    return await counts;
  } catch (error) {
    memo?.delete(today);
    throw error;
  }
}

async function readReleaseHeadCounts(
  client: Pick<Client, "execute">,
  today: string,
): Promise<ReleaseHeadCounts> {
  const result = await client.execute({
    args: [today],
    sql: `select count(*) as after_today,
          coalesce(sum(case when ${validReleaseDateSql("tracks.release_date")} then 1 else 0 end), 0) as future_count
          from tracks indexed by tracks_release_date_track_id_idx
          where tracks.release_date > ? and ${publicTrackWhere("tracks")}`,
  });
  const row = typedRows<{ after_today: number; future_count: number }>(result.rows)[0];
  const futureCount = Number(row?.future_count ?? 0);
  return { futureCount, retainedHeadCount: Number(row?.after_today ?? 0) - futureCount };
}

export async function countAllTracks(now: Date = new Date()): Promise<number> {
  const today = releaseTodayUtc(now);
  const clauses = tracksHubClauses({}, {}, today);
  return memoizedAggregate(aggregateKey("count", clauses), async () => {
    const db = await getDb();
    const projected = await readProjectedDefaultTrackTotal(db);
    if (projected !== undefined) {
      return projected - (await releaseHeadCounts(db, today)).futureCount;
    }
    const result = await db.execute(tracksHubCountQuery({}, {}, today));
    return Number(typedRows<{ total: number }>(result.rows)[0]?.total ?? 0);
  });
}

export async function readDefaultTracksHubTotal(client: Pick<Client, "execute">): Promise<number> {
  const projected = await readProjectedDefaultTrackTotal(client);
  if (projected !== undefined) {
    return projected;
  }
  const result = await client.execute(tracksHubCountQuery({}));
  return Number(typedRows<{ total: number }>(result.rows)[0]?.total ?? 0);
}

function isYearBucket(year: string): boolean {
  return /^\d{4}$/.test(year);
}

export function yearPages(
  counts: { n: number; year: string }[],
  pageSize: number,
): TracksHubYearLaneEntry[] {
  const lane: TracksHubYearLaneEntry[] = [];
  let rank = 0;

  for (const { n, year } of counts) {
    if (isYearBucket(year)) {
      lane.push({ page: Math.floor(rank / pageSize) + 1, year });
    }

    rank += Number(n);
  }

  return lane;
}

export function tracksHubYearLaneQuery(
  filters: TracksHubFilters,
  resolved: ResolvedFilterEntities = {},
  today?: string,
): {
  args: (number | string)[];
  clauses: Clause[];
  sql: string;
} {
  const clauses: Clause[] = [
    { args: [], sql: `tracks.release_date is not null` },
    ...tracksHubClauses(filters, resolved, today),
  ];
  const { args, where } = whereFor(clauses);

  return {
    args,
    clauses,

    sql: `select substr(tracks.release_date, 1, 4) as year, count(*) as n
          from tracks
          ${findingsJoinFor(clauses)}
          ${where}
          group by year
          order by year desc`,
  };
}

export async function listTracksHubYearLane(
  filters: TracksHubFilters,
  now: Date = new Date(),
): Promise<TracksHubYearLaneEntry[]> {
  const db = await getDb();
  const boundary = releaseTodayUtc(now);
  const today = (await releaseHeadCounts(db, boundary)).futureCount > 0 ? boundary : undefined;
  const resolved = await resolveTracksHubEntities(filters);
  const { clauses, ...query } = tracksHubYearLaneQuery(filters, resolved, today);

  return memoizedAggregate(aggregateKey("years", clauses), async () => {
    if (tracksHubClauses(filters, resolved).length === 1) {
      const projected = await readProjectedAggregateBuckets(db, "release_date_bucket", today);
      if (projected !== undefined) {
        return yearPages(
          projected
            .filter(({ count }) => count > 0)
            .map(({ bucket, count }) => ({ n: count, year: bucket })),
          TRACKS_HUB_PAGE_SIZE,
        );
      }
    }
    const result = await db.execute(query);

    return yearPages(typedRows<{ n: number; year: string }>(result.rows), TRACKS_HUB_PAGE_SIZE);
  });
}

export const TRACKS_SOUND_DEPTH = TRACKS_HUB_PAGE_SIZE * 10;

export type TracksHubSoundPage = {
  anchors: string[];
  hub: CatalogueHubNumberedPage<TracksHubEntry>;
  ranked: boolean;
};

async function rankedSoundIds(
  style: SearchStyle,
  probe: number[],
  filters: TracksHubFilters,
  resolved: ResolvedFilterEntities,
  today: string,
): Promise<string[] | null> {
  const { bpmMax, bpmMin, sound: _sound, ...rest } = filters;
  const columnClauses = tracksHubClauses(rest, resolved);
  const bpmClauses = tracksHubClauses({ bpmMax, bpmMin }, resolved);
  const sonarRoute = columnClauses.length === 1;
  const clauses = sonarRoute
    ? []
    : [
        ...tracksHubClauses({ ...rest, bpmMax, bpmMin }, resolved),
        { args: [today], sql: releasedByTodaySql("tracks.release_date") },
      ];
  const key = `sound:${style.slug}:${today}:${hubClauseSetKey([...columnClauses, ...bpmClauses])}`;
  const unavailable = Symbol("unavailable");

  try {
    return await memoizedAggregate(key, async () => {
      const ranked = await rankTrackIdsByProbe(probe, {
        clauses,
        depth: TRACKS_SOUND_DEPTH,
        from: findingsJoinFor(clauses),
        publicDuration: sonarRoute,
        releasedBy: sonarRoute ? today : undefined,
        sonarFilter: sonarRoute ? { bpmMax, bpmMin } : undefined,
      });

      if (ranked === null) {
        throw unavailable;
      }

      return ranked;
    });
  } catch (error) {
    if (error === unavailable) {
      return null;
    }

    throw error;
  }
}

export async function listTracksHubSoundPage(
  filters: TracksHubFilters,
  style: SearchStyle,
  page: number,
  now: Date = new Date(),
  options: {
    beforeVector?: () => Promise<void>;
  } = {},
): Promise<TracksHubSoundPage> {
  const { sound: _sound, ...plain } = filters;
  const probe = await resolveStyleProbe(style);
  const newestFirst = async (anchors: string[]): Promise<TracksHubSoundPage> => ({
    anchors,
    hub: await listTracksHubPage(plain, page, now),
    ranked: false,
  });

  if (probe.status !== "ready") {
    return newestFirst([]);
  }

  const resolved = await resolveTracksHubEntities(plain);

  await options.beforeVector?.();

  const ids = await rankedSoundIds(style, probe.probe, plain, resolved, releaseTodayUtc(now));

  if (ids === null) {
    return newestFirst(probe.anchors);
  }

  const limit = TRACKS_HUB_PAGE_SIZE;
  const pageIds = ids.slice((page - 1) * limit, page * limit);

  if (pageIds.length === 0 && page > 1) {
    throw new CatalogueHubPageOutOfRangeError();
  }

  const rows: TracksHubRow[] = [];

  if (pageIds.length > 0) {
    const db = await getDb();
    const hydrated = await db.execute(tracksHubHydrateQuery(pageIds));
    const byId = new Map(typedRows<TracksHubRow>(hydrated.rows).map((row) => [row.track_id, row]));

    for (const id of pageIds) {
      const row = byId.get(id);

      if (row) {
        rows.push(row);
      }
    }
  }

  return {
    anchors: probe.anchors,
    hub: {
      items: rows.map(toTracksHubEntry),
      page,
      pageCount: Math.max(Math.ceil(ids.length / limit), 1),
      total: ids.length,
    },
    ranked: true,
  };
}
