import { type FreshTrack } from "@fluncle/contracts";
import { bestAlbumCoverUrl, bestArtistAvatarUrl } from "../media";
import { hasPreviewSource } from "../track-preview";
import { publicTrackWhere } from "../../db/public-track-visibility";
import { parseArtistsJson } from "./artists";
import { listedArtistWhere } from "../artist-visibility";
import { getDb, typedRows } from "./db";
import {
  datedReleaseByTodaySql,
  FRESH_WINDOW_DAYS,
  releaseDayUtc,
  releaseTodayUtc,
  releaseWindowLowerBound,
} from "./release-day";
import {
  type CatalogueTrackItem,
  FINDINGS_FROM,
  LEAN_TRACK_SELECT,
  type TrackListItem,
  toPublicTrackListItem,
  toTrackListItem,
  type TrackRow,
} from "./tracks";

export const LEAD_ARTIST_JOIN = `left join artists fresh_lead_artist on fresh_lead_artist.id = (
        select ta.artist_id from track_artists ta
        where ta.track_id = tracks.track_id
        order by ta.position asc limit 1)
      and ${listedArtistWhere("fresh_lead_artist")}`;
export const LEAD_ARTIST_SELECT = `fresh_lead_artist.image_url as artist_image_url,
       fresh_lead_artist.image_key as artist_image_key,
       fresh_lead_artist.image_state as artist_image_state,
       fresh_lead_artist.image_updated_at as artist_image_updated_at`;

export type LeadArtistRow = {
  artist_image_key: string | null;
  artist_image_state: string | null;
  artist_image_updated_at: string | null;
  artist_image_url: string | null;
};

export function leadArtistAvatarUrl(row: LeadArtistRow): string | undefined {
  return bestArtistAvatarUrl({
    imageKey: row.artist_image_key,
    imageState: row.artist_image_state,
    imageUpdatedAt: row.artist_image_updated_at,
    imageUrl: row.artist_image_url,
  });
}

export { FRESH_WINDOW_DAYS } from "./release-day";

export const FRESH_FINDINGS_LIMIT = 60;
export const FRESH_CATALOGUE_LIMIT = 300;

export const FRESH_RECORDS_LIMIT = 24;

export type FreshCatalogueItem = CatalogueTrackItem & {
  album?: string;

  albumSlug?: string;

  albumTrackCount?: number;
  artistAvatarUrl?: string;

  isrc?: string;
  releaseDate: string;
};

export type FreshFinding = TrackListItem & {
  albumTrackCount?: number;
  artistAvatarUrl?: string;
};

export type FreshCoverage =
  | { kind: "complete" }
  | { kind: "partial"; since: string }
  | { kind: "truncated"; day: string };

export type FreshRecord = {
  artists: string[];

  coverImageUrl: string | undefined;
  name: string;
  releaseDate: string;

  slug: string;

  trackCount: number;
};

export type FreshReleases = {
  catalogue: FreshCatalogueItem[];
  coverage: FreshCoverage;

  findings: FreshFinding[];

  windowDays: number;
};

type FreshCatalogueRow = LeadArtistRow & {
  album: string | null;
  album_image_key: string | null;
  album_image_state: string | null;
  album_image_updated_at: string | null;
  album_image_url: string | null;
  album_slug: string | null;
  album_track_count: number | null;
  artists_json: string;
  bpm: number | null;
  duration_ms: number;
  isrc: string | null;
  key: string | null;
  preview_url: string | null;
  release_date: string;
  spotify_url: string | null;
  title: string;
  track_id: string;
};

type FreshRecordRow = {
  artists: string | null;
  cover_url: string | null;
  image_key: string | null;
  image_state: string | null;
  image_updated_at: string | null;
  name: string;
  release_date: string;
  slug: string;
  track_count: number;
};

function freshWindow(now: Date): { today: string; windowStart: string } {
  return {
    today: releaseTodayUtc(now),
    windowStart: releaseWindowLowerBound(releaseDayUtc(now, FRESH_WINDOW_DAYS)),
  };
}

function limitCut(rows: { releaseDate?: string }[], limit: number): string | undefined {
  return rows.length > limit ? (rows[limit]?.releaseDate ?? "") : undefined;
}

function trimToCoverage<F extends { releaseDate?: string }, C extends { releaseDate: string }>(
  findings: F[],
  catalogue: C[],
  limits: { catalogue: number; findings: number },
  overflowDays: (string | null | undefined)[] = [
    limitCut(findings, limits.findings),
    limitCut(catalogue, limits.catalogue),
  ],
): { catalogue: C[]; coverage: FreshCoverage; findings: F[] } {
  const cuts = overflowDays.filter((cut): cut is string => cut != null);

  if (cuts.length === 0) {
    return { catalogue, coverage: { kind: "complete" }, findings };
  }

  const floor = cuts.reduce((newest, cut) => (cut > newest ? cut : newest));
  const keptFindings = findings.filter((finding) => (finding.releaseDate ?? "") > floor);
  const keptCatalogue = catalogue.filter((track) => track.releaseDate > floor);
  const oldest = [
    ...keptFindings.map((finding) => finding.releaseDate ?? ""),
    ...keptCatalogue.map((track) => track.releaseDate),
  ]
    .filter(Boolean)
    .reduce<string | undefined>(
      (min, date) => (min === undefined || date < min ? date : min),
      undefined,
    );

  if (oldest === undefined) {
    return {
      catalogue: catalogue
        .filter((track) => track.releaseDate === floor)
        .slice(0, limits.catalogue),
      coverage: { day: floor, kind: "truncated" },
      findings: findings
        .filter((finding) => finding.releaseDate === floor)
        .slice(0, limits.findings),
    };
  }

  return {
    catalogue: keptCatalogue,
    coverage: { kind: "partial", since: oldest },
    findings: keptFindings,
  };
}

const FRESH_RANGE = `tracks.release_date >= ? and ${datedReleaseByTodaySql("tracks.release_date")}
  order by tracks.release_date desc, tracks.track_id desc limit ?`;
const FRESH_CATALOGUE_RANGE = `tracks.is_catalogue = 1 and ${publicTrackWhere("tracks")} and ${FRESH_RANGE}`;

export async function listFreshReleases(
  now: Date = new Date(),
  options?: { catalogueLimit?: number },
): Promise<FreshReleases> {
  const db = await getDb();

  const { today, windowStart } = freshWindow(now);
  const catalogueLimit = Math.min(
    options?.catalogueLimit ?? FRESH_CATALOGUE_LIMIT,
    FRESH_CATALOGUE_LIMIT,
  );

  const [findingsResult, catalogueResult] = await Promise.all([
    db.execute({
      args: [windowStart, today, FRESH_FINDINGS_LIMIT + 1],
      sql: `select ${LEAN_TRACK_SELECT}, ${LEAD_ARTIST_SELECT},
                   (select renderable_track_count from albums where albums.id = tracks.album_id) as album_track_count
            from ${FINDINGS_FROM}
            ${LEAD_ARTIST_JOIN}
            where ${FRESH_RANGE}`,
    }),

    db.execute({
      args: [windowStart, today, catalogueLimit + 1],
      sql: `select tracks.track_id, tracks.title, tracks.artists_json, tracks.album,
                   tracks.spotify_url, tracks.release_date, tracks.album_image_url,
                   tracks.duration_ms, tracks.bpm, tracks.key, tracks.preview_url, tracks.isrc,
                   -- The album entity: its slug keys the page's release grouping, and its owned
                   -- cover master shows here as it does on the hub and the entity pages. Each is
                   -- a primary-key lookup per EMITTED row (the index-ordered scan stops at the
                   -- limit).
                   (select slug from albums where albums.id = tracks.album_id) as album_slug,
                   (select renderable_track_count from albums where albums.id = tracks.album_id) as album_track_count,
                   (select image_key from albums where albums.id = tracks.album_id) as album_image_key,
                   (select image_state from albums where albums.id = tracks.album_id) as album_image_state,
                   (select image_updated_at from albums where albums.id = tracks.album_id) as album_image_updated_at,
                   ${LEAD_ARTIST_SELECT}
            from tracks
            ${LEAD_ARTIST_JOIN}
            where ${FRESH_CATALOGUE_RANGE}`,
    }),
  ]);

  const findings: FreshFinding[] = typedRows<
    TrackRow & LeadArtistRow & { album_track_count: number | null }
  >(findingsResult.rows).map((row) => ({
    ...toPublicTrackListItem(toTrackListItem(row)),
    albumTrackCount: row.album_track_count ?? undefined,
    artistAvatarUrl: leadArtistAvatarUrl(row),
  }));
  const catalogue: FreshCatalogueItem[] = typedRows<FreshCatalogueRow>(catalogueResult.rows).map(
    (row) => ({
      album: row.album ?? undefined,
      albumImageUrl: bestAlbumCoverUrl({
        imageKey: row.album_image_key,
        imageState: row.album_image_state,
        imageUpdatedAt: row.album_image_updated_at,
        spotifyUrl: row.album_image_url,
      }),
      albumSlug: row.album_slug ?? undefined,
      albumTrackCount: row.album_track_count ?? undefined,
      artistAvatarUrl: leadArtistAvatarUrl(row),
      artists: parseArtistsJson(row.artists_json),
      bpm: row.bpm ?? undefined,
      durationMs: row.duration_ms || undefined,
      isrc: row.isrc ?? undefined,
      key: row.key ?? undefined,
      previewable: hasPreviewSource({ isrc: row.isrc, previewUrl: row.preview_url }),
      releaseDate: row.release_date,
      spotifyUrl: row.spotify_url ?? undefined,
      title: row.title,
      trackId: row.track_id,
    }),
  );

  return {
    ...trimToCoverage(findings, catalogue, {
      catalogue: catalogueLimit,
      findings: FRESH_FINDINGS_LIMIT,
    }),
    windowDays: FRESH_WINDOW_DAYS,
  };
}

export async function listFreshRecords(now: Date = new Date()): Promise<FreshRecord[]> {
  const db = await getDb();
  const { today, windowStart } = freshWindow(now);
  const result = await db.execute({
    args: [windowStart, today, FRESH_RECORDS_LIMIT],
    sql: `with picked as materialized (
            select al.id as album_id, al.slug as slug, min(al.name) as name,
                   max(tracks.release_date) as release_date,
                   count(distinct tracks.track_id) as track_count,
                   group_concat(distinct credit.value) as artists,
                   al.image_key as image_key, al.image_state as image_state,
                   al.image_updated_at as image_updated_at
            from tracks
            join albums al on al.id = tracks.album_id
            join json_each(tracks.artists_json) credit
            where tracks.release_date >= ? and ${datedReleaseByTodaySql("tracks.release_date")}
              and ${publicTrackWhere("tracks")}
            group by al.id
            order by max(tracks.release_date) desc, min(al.name) collate nocase asc
            limit ?
          )
          select picked.slug, picked.name, picked.release_date, picked.track_count,
                 picked.artists, picked.image_key, picked.image_state, picked.image_updated_at,
                 (select t2.album_image_url
                    from tracks t2
                    where t2.album_id = picked.album_id and t2.album_image_url is not null
                      and ${publicTrackWhere("t2")}
                    order by t2.release_date is null asc, t2.release_date desc, t2.track_id asc
                    limit 1) as cover_url
          from picked
          order by picked.release_date desc, picked.name collate nocase asc`,
  });

  return typedRows<FreshRecordRow>(result.rows).map((row) => ({
    artists: (row.artists ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
    coverImageUrl: bestAlbumCoverUrl({
      imageKey: row.image_key,
      imageState: row.image_state,
      imageUpdatedAt: row.image_updated_at,
      spotifyUrl: row.cover_url,
    }),
    name: row.name,
    releaseDate: row.release_date,
    slug: row.slug,
    trackCount: row.track_count,
  }));
}

export const FRESH_TRACKS_DEFAULT = 50;
export const FRESH_TRACKS_MAX = 100;

export type { FreshTrack };

export type FreshTracks = {
  albums: FreshRecord[];
  tracks: FreshTrack[];
  windowDays: number;
};

export function clampFreshLimit(limit?: number): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return FRESH_TRACKS_DEFAULT;
  }
  return Math.max(1, Math.min(FRESH_TRACKS_MAX, Math.floor(limit)));
}

type FlatTrackRow = Pick<FreshCatalogueRow, "artists_json" | "release_date" | "title"> & {
  overflow_day: string | null;
};

type FlatCatalogueRow = FlatTrackRow & Pick<FreshCatalogueRow, "spotify_url">;

type FlatFindingRow = FlatTrackRow &
  Pick<
    TrackRow,
    | "album_image_key"
    | "album_image_state"
    | "album_image_updated_at"
    | "album_image_url"
    | "bpm"
    | "duration_ms"
    | "key"
    | "log_id"
    | "spotify_url"
  >;

async function listFlatTracks(limit: number, now = new Date()): Promise<FreshTrack[]> {
  const db = await getDb();
  const { today, windowStart } = freshWindow(now);
  const columns = "title, artists_json, release_date, spotify_url";
  const read = (pool: string, cap: number, projection: string) =>
    db.execute({
      args: [windowStart, today, cap + 1, cap, limit - 1],
      sql: `with pool as materialized (${pool})
            select ${projection},
                   (select release_date from pool order by release_date desc limit 1 offset ?) as overflow_day
            from pool
            where release_date >= coalesce(
              (select release_date from pool order by release_date desc limit 1 offset ?), '')
            order by release_date desc, track_id desc`,
    });

  const [findingsResult, catalogueResult] = await Promise.all([
    read(
      `select tracks.track_id, tracks.title, tracks.artists_json, tracks.release_date, tracks.spotify_url,
              tracks.bpm, tracks.key, tracks.duration_ms, tracks.album_image_url,
              findings.log_id, al.image_key as album_image_key, al.image_state as album_image_state,
              al.image_updated_at as album_image_updated_at
       from ${FINDINGS_FROM} left join albums al on al.id = tracks.album_id
       where ${FRESH_RANGE}`,
      FRESH_FINDINGS_LIMIT,
      `${columns}, bpm, key, duration_ms, album_image_url, log_id,
       album_image_key, album_image_state, album_image_updated_at`,
    ),
    read(
      `select track_id, ${columns} from tracks where ${FRESH_CATALOGUE_RANGE}`,
      FRESH_CATALOGUE_LIMIT,
      columns,
    ),
  ]);

  const findingRows = typedRows<FlatFindingRow>(findingsResult.rows);
  const catalogueRows = typedRows<FlatCatalogueRow>(catalogueResult.rows);
  const findings: FreshTrack[] = findingRows.map((row) => ({
    artists: parseArtistsJson(row.artists_json),
    bpm: row.bpm ?? undefined,
    certified: true,
    coverImageUrl: bestAlbumCoverUrl({
      imageKey: row.album_image_key,
      imageState: row.album_image_state,
      imageUpdatedAt: row.album_image_updated_at,
      spotifyUrl: row.album_image_url,
    }),
    durationMs: row.duration_ms,
    key: row.key ?? undefined,
    logId: row.log_id ?? undefined,
    releaseDate: row.release_date,
    spotifyUrl: row.spotify_url,
    title: row.title,
  }));
  const catalogue: FreshTrack[] = catalogueRows.map((row) => ({
    artists: parseArtistsJson(row.artists_json),
    certified: false,
    releaseDate: row.release_date,
    spotifyUrl: row.spotify_url ?? undefined,
    title: row.title,
  }));

  const covered = trimToCoverage(
    findings,
    catalogue,
    {
      catalogue: FRESH_CATALOGUE_LIMIT,
      findings: FRESH_FINDINGS_LIMIT,
    },
    [findingRows[0]?.overflow_day, catalogueRows[0]?.overflow_day],
  );

  return [...covered.findings, ...covered.catalogue]
    .sort((a, b) => {
      if (a.releaseDate !== b.releaseDate) {
        return a.releaseDate < b.releaseDate ? 1 : -1;
      }
      if (a.certified !== b.certified) {
        return a.certified ? -1 : 1;
      }
      return a.title.localeCompare(b.title);
    })
    .slice(0, limit);
}

export async function listFreshTracks(options?: {
  albums?: boolean;
  limit?: number;
  now?: Date;
  tracks?: boolean;
}): Promise<FreshTracks> {
  const limit = clampFreshLimit(options?.limit);
  const [tracks, albums] = await Promise.all([
    options?.tracks === false ? [] : listFlatTracks(limit, options?.now),
    options?.albums === false ? [] : listFreshRecords(options?.now),
  ]);

  return { albums, tracks, windowDays: FRESH_WINDOW_DAYS };
}
