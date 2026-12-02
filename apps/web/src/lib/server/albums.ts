import { type Client } from "@libsql/client";
import { randomUUID } from "node:crypto";
import { type AlbumDetail, type AlbumListItem } from "@fluncle/contracts";
import { slugify } from "@fluncle/contracts/util/galaxy-slug";
import { publicTrackWhere } from "../../db/public-track-visibility";
import { bestAlbumCoverUrl } from "../media";
import { parseArtistsJson } from "./artist-names";
import { bioBypassColumns } from "./bio-review";
import { getDb, typedRows } from "./db";
import {
  markDueWorkSourceMaintenanceFromSelectStatements,
  markDueWorkSourceMaintenanceStatements,
} from "./due-work";
import { entityPlayableSql } from "./entity-queue";
import { isTrackWorkDueCutoverEnabled, readPromotedDueWorkPage } from "./due-work-cutover";
import { hasPublicGraphTracks, relinkTracksToEntity } from "./hub-counts";
import { validReleaseDateSql } from "./release-day";
import {
  type CatalogueBrowsePage,
  type CatalogueBrowseQuery,
  type CatalogueHubNumberedPage,
  type CatalogueHubQuery,
  type HubOrder,
  type CatalogueListPage,
  countIndexableHubEntities,
  type EntitySitemapLight,
  type EntitySitemapRow,
  entitySitemapLight,
  entitySitemapLastmod,
  sitemapSlugSpan,
  hubCountsBySlug,
  hubFindingCountsBySlug,
  hubInclusionWhere,
  listCatalogueBrowsePage,
  listHubPage,
  hubHasRecentActivity,
  listHubThisMonth,
} from "./labels";

export const ALBUM_INDEX_MIN_TRACKS = 3;

type AlbumRow = {
  created_at: string;
  id: string;
  name: string;
  slug: string;
  updated_at: string;
};

export type AlbumRecord = {
  bio?: string;

  discogsCatno?: string;
  id: string;
  name: string;

  releaseDate?: string;

  releaseGroupMbid?: string;
  renderableTrackCount: number;
  slug: string;

  upc?: string;
};

const ALBUM_COLUMNS = "id, name, slug, created_at, updated_at";

export function albumSlug(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }

  const slug = slugify(raw.trim());

  return slug === "" ? undefined : slug;
}

function toAlbumRecord(row: AlbumRow & { renderable_track_count: number }): AlbumRecord {
  return {
    id: row.id,
    name: row.name,
    renderableTrackCount: Number(row.renderable_track_count),
    slug: row.slug,
  };
}

export async function ensureAlbum(
  raw: string | null | undefined,
  releaseGroupMbid?: null | string,
  client?: Pick<Client, "batch" | "execute">,
): Promise<string | undefined> {
  const db = client ?? (await getDb());
  const mbid =
    typeof releaseGroupMbid === "string" && releaseGroupMbid.trim()
      ? releaseGroupMbid.trim()
      : null;

  if (mbid) {
    const byMbid = await db.execute({
      args: [mbid],
      sql: `select id from albums where release_group_mbid = ? limit 1`,
    });
    const existingId = typedRows<{ id: string }>(byMbid.rows)[0]?.id;

    if (existingId) {
      return existingId;
    }
  }

  const slug = albumSlug(raw);

  if (!slug || typeof raw !== "string") {
    return undefined;
  }

  const now = new Date().toISOString();
  const albumId = `alb_${randomUUID()}`;

  await db.batch(
    [
      {
        args: [albumId, raw.trim(), slug, mbid, now, now],
        sql: `insert into albums (id, name, slug, release_group_mbid, created_at, updated_at)
              values (?, ?, ?, ?, ?, ?)
              on conflict (slug) do nothing`,
      },
      ...markDueWorkSourceMaintenanceStatements([{ subjectId: albumId, subjectType: "album" }], {
        onlyIfPreviousStatementChanged: true,
        producer: "album-mint",
      }),
    ],
    "write",
  );

  const result = await db.execute({
    args: [slug],
    sql: `select id, release_group_mbid from albums where slug = ? limit 1`,
  });
  const row = typedRows<{ id: string; release_group_mbid: null | string }>(result.rows)[0];

  if (!row) {
    return undefined;
  }

  if (mbid && !row.release_group_mbid) {
    await db
      .execute({
        args: [mbid, new Date().toISOString(), row.id],
        sql: `update albums set release_group_mbid = ?, updated_at = ?
              where id = ? and release_group_mbid is null`,
      })
      .catch(() => undefined);
  }

  return row.id;
}

export async function linkTrackToAlbum(
  trackId: string,
  raw: string | null | undefined,
): Promise<void> {
  const albumId = await ensureAlbum(raw);

  if (!albumId) {
    return;
  }

  await relinkTracksToEntity("albums", albumId, [trackId]);
}

export async function getAlbumBySlug(slug: string): Promise<AlbumRecord | undefined> {
  const db = await getDb();

  const result = await db.execute({
    args: [slug],
    sql: `select ${ALBUM_COLUMNS}, bio, release_group_mbid, upc, discogs_catno,
                 renderable_track_count,
                 (select min(t.release_date) from tracks t
                    where t.album_id = albums.id and t.release_date is not null
                      and ${publicTrackWhere("t")}) as release_date
          from albums where slug = ? limit 1`,
  });

  const row = typedRows<
    AlbumRow & {
      bio: string | null;
      discogs_catno: string | null;
      release_date: string | null;
      release_group_mbid: string | null;
      renderable_track_count: number;
      upc: string | null;
    }
  >(result.rows)[0];

  return row
    ? {
        ...toAlbumRecord(row),
        bio: typeof row.bio === "string" && row.bio.trim() ? row.bio : undefined,
        discogsCatno:
          typeof row.discogs_catno === "string" && row.discogs_catno.trim()
            ? row.discogs_catno
            : undefined,
        releaseDate:
          typeof row.release_date === "string" && row.release_date ? row.release_date : undefined,
        releaseGroupMbid:
          typeof row.release_group_mbid === "string" && row.release_group_mbid
            ? row.release_group_mbid
            : undefined,
        upc: typeof row.upc === "string" && row.upc ? row.upc : undefined,
      }
    : undefined;
}

export type AlbumDiscogsFacts = {
  catno?: string;

  styles?: string[];
};

export async function storeAlbumDiscogsFacts(
  albumId: string,
  facts: AlbumDiscogsFacts,
): Promise<boolean> {
  const db = await getDb();
  const catno = facts.catno?.trim();
  const styles = (facts.styles ?? []).map((style) => style.trim()).filter((style) => style !== "");
  const now = new Date().toISOString();

  const result = await db.execute({
    args: [
      catno && catno.length > 0 ? catno : null,
      styles.length > 0 ? JSON.stringify(styles) : null,
      catno && catno.length > 0 ? "resolved" : "none",
      now,
      now,
      albumId,
    ],
    sql: `update albums
            set discogs_catno = ?,
                discogs_styles = ?,
                discogs_state = ?,
                discogs_failures = 0,
                discogs_attempted_at = ?,
                updated_at = ?
          where id = ? and discogs_state = 'pending'`,
  });

  return result.rowsAffected > 0;
}

export async function recordAlbumDiscogsFailure(albumId: string): Promise<void> {
  const db = await getDb();

  await db.execute({
    args: [new Date().toISOString(), albumId],
    sql: `update albums
            set discogs_failures = discogs_failures + 1,
                discogs_attempted_at = ?
          where id = ? and discogs_state = 'pending'`,
  });
}

export async function storeAlbumDiscogsFactsForTrack(
  trackId: string,
  facts: AlbumDiscogsFacts,
): Promise<boolean> {
  const db = await getDb();
  const target = await db.execute({
    args: [trackId],
    sql: `select album_id from tracks where track_id = ? and album_id is not null limit 1`,
  });

  const albumId = typedRows<{ album_id: string }>(target.rows)[0]?.album_id;

  return typeof albumId === "string" ? storeAlbumDiscogsFacts(albumId, facts) : false;
}

export async function fillEmptyAlbumBio(
  slug: string,
  bio: string,
  promptVersion?: number | null,
  gateBypass?: readonly string[] | null,
): Promise<boolean> {
  const db = await getDb();
  const now = new Date().toISOString();
  const [bypassedAt, violations] = bioBypassColumns(gateBypass, now);
  const results = await db.batch(
    [
      ...markDueWorkSourceMaintenanceFromSelectStatements(
        "album",
        {
          args: [slug],
          sql: `select id as subject_id from albums
                where slug = ? and (bio is null or trim(bio) = '')`,
        },
        { producer: "album-bio-fill" },
      ),
      {
        args: [bio, promptVersion ?? null, bypassedAt, violations, now, slug],
        sql: `update albums
                set bio = ?, bio_prompt_version = ?, bio_status = 'resolved',
                    bio_gate_bypassed_at = ?, bio_voice_violations = ?, updated_at = ?
              where slug = ?
                and (bio is null or trim(bio) = '')`,
      },
    ],
    "write",
  );

  return (results.at(-1)?.rowsAffected ?? 0) > 0;
}

export type AlbumBioWorkItem = { id: string; name: string; slug: string };

export async function listAlbumsMissingBio(limit: number): Promise<AlbumBioWorkItem[]> {
  const db = await getDb();

  if (await isTrackWorkDueCutoverEnabled()) {
    const page = await readPromotedDueWorkPage(db, "album.bio", { limit });
    if (page.subjectIds.length === 0) {
      return [];
    }

    const result = await db.execute({
      args: page.subjectIds,
      sql: `select id, name, slug from albums
            where id in (${page.subjectIds.map(() => "?").join(", ")})`,
    });
    const hydratedById = new Map(
      typedRows<AlbumBioWorkItem>(result.rows).map((row) => [row.id, row] as const),
    );
    return page.subjectIds.flatMap((id) => {
      const row = hydratedById.get(id);
      return row ? [row] : [];
    });
  }

  const result = await db.execute({
    args: [limit],
    sql: `select a.id, a.name, a.slug
          from albums a
          where (a.bio is null or trim(a.bio) = '')
            and ${hubInclusionWhere("a", ALBUM_INDEX_MIN_TRACKS)}
          order by a.created_at asc
          limit ?`,
  });

  return typedRows<{ id: string; name: string; slug: string }>(result.rows).map((row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
  }));
}

const ALBUM_COVER_SELECT = `albums.image_key as image_key, albums.image_state as image_state,
           albums.image_updated_at as image_updated_at`;

type AlbumCoverRow = {
  cover_url?: null | string;
  image_key?: null | string;
  image_state?: null | string;
  image_updated_at?: null | string;
};

function albumCover(row: AlbumCoverRow): string | undefined {
  return bestAlbumCoverUrl({
    imageKey: row.image_key,
    imageState: row.image_state,
    imageUpdatedAt: row.image_updated_at,
    spotifyUrl: row.cover_url,
  });
}

export function albumSitemapWindowStatement(minTracks: number, limit: number, afterSlug?: string) {
  const seek = afterSlug === undefined ? "albums.slug >= ?" : "albums.slug > ?";

  return {
    args: [afterSlug ?? "", minTracks, limit],
    sql: `select albums.slug as slug, version.changed_at, ${ALBUM_COVER_SELECT}
          from albums
          left join search_page_versions version on version.kind = 'album' and version.subject_id = albums.slug
          where ${seek} and albums.renderable_track_count >= ?
          order by albums.slug asc
          limit ?`,
  };
}

export function albumSitemapLightStatement(
  minTracks: number,
  span: { first: string; last: string },
) {
  return {
    args: [span.first, span.last, minTracks],
    sql: `select albums.slug as slug, f.added_at as added_at, f.log_id as log_id,
                 t.track_id as track_id, t.album_image_url as album_image_url
          from findings f
          cross join tracks t on t.track_id = f.track_id
          cross join albums on albums.id = t.album_id
          where albums.slug >= ? and albums.slug <= ?
            and albums.renderable_track_count >= ?`,
  };
}

export async function listAlbumSitemapRows(
  minTracks: number,
  window?: { afterSlug?: string; limit: number },
): Promise<EntitySitemapRow[]> {
  const db = await getDb();

  if (window) {
    const rows = typedRows<AlbumCoverRow & { changed_at: string | null; slug: string }>(
      (await db.execute(albumSitemapWindowStatement(minTracks, window.limit, window.afterSlug)))
        .rows,
    );
    const span = sitemapSlugSpan(rows);
    const light = span
      ? entitySitemapLight((await db.execute(albumSitemapLightStatement(minTracks, span))).rows)
      : new Map<string, EntitySitemapLight>();

    return rows.map((row) => ({
      coverImageUrl: albumCover({ ...row, cover_url: light.get(row.slug)?.coverUrl }),
      lastmod: entitySitemapLastmod(row.changed_at, light.get(row.slug)?.lastmod),
      slug: row.slug,
    }));
  }

  const result = await db.execute({
    args: [minTracks],
    sql: `select albums.slug as slug, ${ALBUM_COVER_SELECT},
                 nullif(max(coalesce(version.changed_at, ''), coalesce(max(findings.added_at), '')), '') as lastmod,
                 (select t2.album_image_url
                    from findings f2 join tracks t2 on t2.track_id = f2.track_id
                    where t2.album_id = albums.id and f2.log_id is not null
                    order by f2.added_at desc limit 1) as cover_url
          from albums
          join tracks on tracks.album_id = albums.id
          left join findings on findings.track_id = tracks.track_id
          left join search_page_versions version on version.kind = 'album' and version.subject_id = albums.slug
          where albums.renderable_track_count >= ?
          group by albums.id
          order by albums.slug asc`,
  });

  return typedRows<AlbumCoverRow & { lastmod: string | null; slug: string }>(result.rows).map(
    (row) => ({
      coverImageUrl: albumCover(row),
      lastmod: row.lastmod ?? undefined,
      slug: row.slug,
    }),
  );
}

export async function maxAlbumSitemapLastmod(minTracks: number): Promise<string | undefined> {
  const db = await getDb();
  const result = await db.execute({
    args: [minTracks, minTracks],
    sql: `select nullif(max(coalesce(max(findings.added_at), ''), coalesce((
                   select version.changed_at from search_page_versions version
                   cross join albums on albums.slug = version.subject_id
                   where version.kind = 'album' and albums.renderable_track_count >= ?
                   order by version.changed_at desc limit 1
                 ), '')), '') as lastmod
          from findings
          cross join tracks on tracks.track_id = findings.track_id
          cross join albums on albums.id = tracks.album_id
          where albums.renderable_track_count >= ?`,
  });

  return typedRows<{ lastmod: string | null }>(result.rows)[0]?.lastmod ?? undefined;
}

export type AlbumHubEntry = {
  artists: string[];
  year?: string;
  certified: boolean;

  coverImageUrl: string | undefined;
  name: string;
  playable: boolean;
  slug: string;

  trackCount: number;
};

export const ALBUMS_HUB_QUERY: CatalogueHubQuery<AlbumHubEntry> = {
  alias: "albums",
  entity: "albums",
  floor: ALBUM_INDEX_MIN_TRACKS,
  hub: "albums",
  idExpr: "albums.id",
  mapRow: (row) => ({
    artists: row.artists_json
      ? (() => {
          const credits = parseArtistsJson(row.artists_json);
          return credits.length <= 2 ? credits : credits.slice(0, 1);
        })()
      : [],
    certified: Boolean(row.certified),
    coverImageUrl: albumCover(row),
    name: row.name,
    playable: Number(row.playable) === 1,
    slug: row.slug,
    trackCount: Number(row.track_count),
    year: row.latest_release_date?.slice(0, 4) ?? undefined,
  }),
  nameExpr: "albums.name",
  select: `albums.name as name, ${ALBUM_COVER_SELECT},
           ${entityPlayableSql("album", "albums.id")} as playable,
           (select max(t2.release_date) from tracks t2
              where t2.album_id = albums.id
                and t2.dismissed_at is null and t2.duplicate_of_track_id is null
                and ${publicTrackWhere("t2")}
                and ${validReleaseDateSql("t2.release_date")}
                and t2.release_date <= strftime('%Y-%m-%d', 'now')) as latest_release_date,
           (select t2.artists_json from tracks t2
              where t2.album_id = albums.id and ${publicTrackWhere("t2")}
              order by t2.release_date is null asc, t2.release_date desc, t2.track_id asc
              limit 1) as artists_json,
           (select t2.album_image_url from tracks t2
              where t2.album_id = albums.id and t2.album_image_url is not null
                and ${publicTrackWhere("t2")}
              order by t2.release_date is null asc, t2.release_date desc, t2.track_id asc
              limit 1) as cover_url`,
  slugExpr: "albums.slug",
};

export function countIndexableAlbums(): Promise<number> {
  return countIndexableHubEntities(ALBUMS_HUB_QUERY);
}

export function listAlbumsHubPage(
  page: number,
  nameFilter?: string,
  order: HubOrder = "az",
): Promise<CatalogueHubNumberedPage<AlbumHubEntry>> {
  return listHubPage(ALBUMS_HUB_QUERY, page, !nameFilter, nameFilter, order);
}

export function albumsHaveRecentActivity(): Promise<boolean> {
  return hubHasRecentActivity(ALBUMS_HUB_QUERY);
}

export function listAlbumsThisMonth(now?: Date, limit?: number): Promise<AlbumHubEntry[]> {
  return listHubThisMonth(ALBUMS_HUB_QUERY, now, limit);
}

const ALBUMS_BROWSE_QUERY: CatalogueBrowseQuery = {
  alias: ALBUMS_HUB_QUERY.alias,
  entity: ALBUMS_HUB_QUERY.entity,
  floor: ALBUMS_HUB_QUERY.floor,
  hub: ALBUMS_HUB_QUERY.hub,
  idExpr: ALBUMS_HUB_QUERY.idExpr,
  nameExpr: "albums.name",
  slugExpr: ALBUMS_HUB_QUERY.slugExpr,
};

export function listAlbumsBrowsePage(page: number): Promise<CatalogueBrowsePage> {
  return listCatalogueBrowsePage(ALBUMS_BROWSE_QUERY, page);
}

const ALBUM_COVER_JSON = `${ALBUM_COVER_SELECT},
           (select t2.album_image_url from tracks t2
              where t2.album_id = albums.id and t2.album_image_url is not null
                and ${publicTrackWhere("t2")}
              order by t2.release_date is null asc, t2.release_date desc, t2.track_id asc
              limit 1) as cover_url`;

export async function listAlbumsApiPage(page: number): Promise<CatalogueListPage<AlbumListItem>> {
  const hub = await listHubPage(ALBUMS_HUB_QUERY, page);
  const findingCounts = await hubFindingCountsBySlug(
    ALBUMS_HUB_QUERY,
    hub.items.map((item) => item.slug),
  );

  return {
    items: hub.items.map((item) => ({
      certified: item.certified,
      coverImageUrl: item.coverImageUrl,
      findingCount: findingCounts.get(item.slug) ?? 0,
      name: item.name,
      slug: item.slug,
      trackCount: item.trackCount,
    })),
    page: hub.page,
    pageCount: hub.pageCount,
    total: hub.total,
  };
}

export async function albumCoverUrl(albumId: string): Promise<string | undefined> {
  const db = await getDb();
  const result = await db.execute({
    args: [albumId],
    sql: `select ${ALBUM_COVER_JSON} from albums where albums.id = ? limit 1`,
  });
  const row = typedRows<AlbumCoverRow>(result.rows)[0];

  return row ? albumCover(row) : undefined;
}

export async function getAlbumDetail(slug: string): Promise<AlbumDetail | undefined> {
  const record = await getAlbumBySlug(slug);

  if (!record) {
    return undefined;
  }

  if (!(await hasPublicGraphTracks("albums", record.id))) {
    return undefined;
  }

  const counts = await hubCountsBySlug(ALBUMS_HUB_QUERY, slug);
  const coverImageUrl = await albumCoverUrl(record.id);

  return {
    bio: record.bio,
    certified: counts.certified,
    coverImageUrl,
    findingCount: counts.findingCount,
    name: record.name,
    releaseDate: record.releaseDate,
    releaseGroupMbid: record.releaseGroupMbid,
    slug: record.slug,
    trackCount: counts.trackCount,
    upc: record.upc,
  };
}
