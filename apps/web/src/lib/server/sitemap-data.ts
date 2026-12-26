import { type InStatement, type ResultSet } from "@libsql/client";
import { DOCS_PAGES } from "../docs-pages";
import { formatSector } from "../log-id-shared";
import { albumCoverAtSize, bestAlbumCoverUrl, mixtapeSetVideoUrl, trackMedia } from "../media";
import { mixtapeCoverUrl, mixtapeDisplayTitle } from "../mixtapes";
import { artistTitleLine, definitionalSentences } from "../log-prose";
import {
  EMPTY_SITEMAP_BAGS,
  SITEMAP_MAX_URLS,
  type SitemapArtist,
  type SitemapBags,
  type SitemapDoc,
  type SitemapEntity,
  type SitemapGalaxy,
  type SitemapIndexStats,
  type SitemapKind,
  type SitemapKindStats,
  type SitemapLogbookEntry,
  type SitemapLogPage,
  type SitemapPages,
  type SitemapSqlWindowedKind,
  sitemapPagesStats,
  shardPath,
} from "../sitemap";
import {
  ALBUM_INDEX_MIN_TRACKS,
  ALBUMS_HUB_QUERY,
  albumSitemapLastmodStatement,
  albumSitemapWindowStatement,
  countIndexableAlbums,
  listAlbumSitemapRows,
} from "./albums";
import {
  ARTIST_INDEX_MIN_FINDINGS,
  artistSitemapLastmodStatement,
  artistSitemapWindowStatement,
  countIndexableArtists,
  indexableArtistCountStatement,
  listArtistSitemapRows,
  parseArtistsJson,
} from "./artists";
import { listedArtistWhere } from "../artist-visibility";
import { getDb, typedRow, typedRows } from "./db";
import {
  GALAXY_INDEX_MIN_FINDINGS,
  galaxySitemapLastmodStatement,
  indexableGalaxyCountStatement,
  listGalaxySitemapRows,
} from "./galaxies-map";
import {
  countIndexableLabels,
  indexableHubCountStatement,
  LABEL_INDEX_MIN_TRACKS,
  LABELS_HUB_QUERY,
  labelSitemapLastmodStatement,
  labelSitemapWindowStatement,
  listLabelSitemapRows,
} from "./labels";
import { purgePathsNow, SITEMAP_CACHE_POLICY } from "./edge-cache";
import { listTrackSitemapRows, trackSitemapLastmodStatement } from "./track-page";
import { getMixChainDepth } from "./tracks";

type SitemapWindow = { after?: string; limit: number };

export function sitemapBoundaryStatement(
  kind: SitemapSqlWindowedKind,
  limit: number,
  after?: string,
) {
  const operator = after === undefined ? ">=" : ">";
  const start = after ?? "";

  switch (kind) {
    case "albums":
      return {
        args: [start, ALBUM_INDEX_MIN_TRACKS, limit],
        sql: `select max(slug) as boundary, count(*) as n from (
                select slug from albums
                where slug ${operator} ? and renderable_track_count >= ?
                order by slug asc limit ?
              )`,
      };
    case "artists":
      return {
        args: [start, ARTIST_INDEX_MIN_FINDINGS, limit],
        sql: `select max(slug) as boundary, count(*) as n from (
                select slug from artists
                where slug ${operator} ? and renderable_track_count >= ?
                  and ${listedArtistWhere("artists")}
                order by slug asc limit ?
              )`,
      };
    case "labels":
      return {
        args: [start, LABEL_INDEX_MIN_TRACKS, limit],
        sql: `select max(slug) as boundary, count(*) as n from (
                select slug from labels
                where slug ${operator} ? and renderable_track_count >= ?
                order by slug asc limit ?
              )`,
      };
    case "logbook": {
      const sector = after === undefined ? Number.MAX_SAFE_INTEGER : Number(after);
      const comparison = after === undefined ? "<=" : "<";
      return {
        args: [sector, limit],
        sql: `select min(sector) as boundary, count(*) as n from (
                select sector from logbook_entries
                where sector ${comparison} ?
                order by sector desc limit ?
              )`,
      };
    }
  }
}

export function sitemapWindowStatement(
  kind: SitemapSqlWindowedKind,
  limit: number,
  after?: string,
) {
  switch (kind) {
    case "albums":
      return albumSitemapWindowStatement(ALBUM_INDEX_MIN_TRACKS, limit, after);
    case "artists":
      return artistSitemapWindowStatement(ARTIST_INDEX_MIN_FINDINGS, limit, after);
    case "labels":
      return labelSitemapWindowStatement(LABEL_INDEX_MIN_TRACKS, limit, after);
    case "logbook":
      return logbookSitemapWindowStatement(limit, after);
  }
}

type TrackRow = {
  added_at: string;
  album_image_key: string | null;
  album_image_state: string | null;
  album_image_updated_at: string | null;
  album_image_url: string | null;
  artists_json: string;
  bpm: number | null;
  lastmod: string;
  log_id: string;
  note: string | null;
  title: string;
  video_url: string | null;
};

type MixtapeRow = {
  lastmod: string;
  log_id: string;
  note: string | null;
  set_video_at: string | null;
  title: string;
};

function trackPage(row: TrackRow): SitemapLogPage {
  const logId = row.log_id;
  const media = trackMedia(logId);
  const artists = parseArtistsJson(row.artists_json);
  const cover = bestAlbumCoverUrl({
    imageKey: row.album_image_key,
    imageState: row.album_image_state,
    imageUpdatedAt: row.album_image_updated_at,
    spotifyUrl: row.album_image_url,
  });
  const imageLoc = albumCoverAtSize(cover, "large") ?? media.coverUrl;

  if (!row.video_url) {
    return { imageLoc, lastmod: row.lastmod, logId };
  }

  const title = artistTitleLine({ artists, title: row.title });
  const description = row.note?.trim()
    ? row.note.trim()
    : definitionalSentences({
        addedAt: row.added_at,
        artists,
        bpm: row.bpm ?? undefined,
        logId,
        title: row.title,
      });

  return {
    imageLoc,
    lastmod: row.lastmod,
    logId,
    video: {
      contentLoc: media.videoUrl,
      description,
      thumbnailLoc: media.coverUrl,
      title,
    },
  };
}

function mixtapePage(row: MixtapeRow): SitemapLogPage {
  const logId = row.log_id;
  const imageLoc = mixtapeCoverUrl(logId, "card");
  const title = mixtapeDisplayTitle(row.title);

  if (!row.set_video_at) {
    return { imageLoc, lastmod: row.lastmod, logId };
  }

  return {
    imageLoc,
    lastmod: row.lastmod,
    logId,
    video: {
      contentLoc: mixtapeSetVideoUrl(logId),
      description: row.note?.trim() ? row.note.trim() : `Fluncle drum & bass mixtape: ${title}.`,
      thumbnailLoc: mixtapeCoverUrl(logId, "card"),
      title,
    },
  };
}

async function readLogPages(): Promise<SitemapLogPage[]> {
  const db = await getDb();
  const [trackResult, mixtapeResult] = await Promise.all([
    db.execute({
      sql: `select findings.log_id, title, artists_json, note, bpm, album_image_url, video_url,
                   findings.added_at,
                   (select image_key from albums where albums.id = tracks.album_id) as album_image_key,
                   (select image_state from albums where albums.id = tracks.album_id) as album_image_state,
                   (select image_updated_at from albums where albums.id = tracks.album_id) as album_image_updated_at,
                   max(coalesce(findings.video_squared_at, ''),
                       coalesce(version.changed_at, findings.updated_at, ''),
                       findings.added_at) as lastmod
            from findings cross join tracks on tracks.track_id = findings.track_id
            left join search_page_versions version on version.kind = 'log' and version.subject_id = findings.log_id
            where findings.log_id is not null`,
    }),
    db.execute({
      sql: `select mixtapes.log_id, title, note, set_video_at,
                   max(coalesce(set_video_at, ''), coalesce(version.changed_at, updated_at, ''), added_at) as lastmod
            from mixtapes
            left join search_page_versions version on version.kind = 'log' and version.subject_id = mixtapes.log_id
            where status = 'published' and log_id is not null and added_at is not null
            order by lastmod desc`,
    }),
  ]);

  const trackPages = typedRows<TrackRow>(trackResult.rows)
    .map(trackPage)
    .sort((left, right) => {
      if (left.lastmod !== right.lastmod) {
        return left.lastmod < right.lastmod ? 1 : -1;
      }

      return left.logId < right.logId ? -1 : left.logId > right.logId ? 1 : 0;
    });

  return [...trackPages, ...typedRows<MixtapeRow>(mixtapeResult.rows).map(mixtapePage)];
}

async function readArtists(window: SitemapWindow): Promise<SitemapArtist[]> {
  return (
    await listArtistSitemapRows(ARTIST_INDEX_MIN_FINDINGS, {
      afterSlug: window.after,
      limit: window.limit,
    })
  ).map((artist) => ({
    imageLoc: albumCoverAtSize(artist.coverImageUrl, "large"),
    lastmod: artist.lastmod,
    slug: artist.slug,
  }));
}

async function readLabels(window: SitemapWindow): Promise<SitemapEntity[]> {
  return (
    await listLabelSitemapRows(LABEL_INDEX_MIN_TRACKS, {
      afterSlug: window.after,
      limit: window.limit,
    })
  ).map((label) => ({
    imageLoc: albumCoverAtSize(label.coverImageUrl, "large"),
    lastmod: label.lastmod,
    slug: label.slug,
  }));
}

async function readAlbums(window: SitemapWindow): Promise<SitemapEntity[]> {
  return (
    await listAlbumSitemapRows(ALBUM_INDEX_MIN_TRACKS, {
      afterSlug: window.after,
      limit: window.limit,
    })
  ).map((album) => ({
    imageLoc: albumCoverAtSize(album.coverImageUrl, "large"),
    lastmod: album.lastmod,
    slug: album.slug,
  }));
}

function logbookSitemapWindowStatement(limit: number, afterSector?: string) {
  const seek = afterSector === undefined ? "sector <= ?" : "sector < ?";

  return {
    args: [afterSector === undefined ? Number.MAX_SAFE_INTEGER : Number(afterSector), limit],
    sql: `select sector, generated_at from logbook_entries
          where ${seek}
          order by sector desc
          limit ?`,
  };
}

async function readLogbook(window: SitemapWindow): Promise<SitemapLogbookEntry[]> {
  const db = await getDb();
  const result = await db.execute(logbookSitemapWindowStatement(window.limit, window.after));

  return typedRows<{ generated_at: string; sector: number }>(result.rows).map((row) => ({
    lastmod: row.generated_at,
    sector: formatSector(row.sector),
  }));
}

async function readGalaxies(): Promise<SitemapGalaxy[]> {
  return listGalaxySitemapRows(GALAXY_INDEX_MIN_FINDINGS);
}

function readDocs(): SitemapDoc[] {
  return [...DOCS_PAGES];
}

function freshest(dates: (string | undefined)[]): string | undefined {
  return dates
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
}

const LOGBOOK_STATS = {
  sql: `select count(*) as n, max(generated_at) as lastmod from logbook_entries`,
};

function aggregate(result: ResultSet | undefined): SitemapKindStats {
  if (!result) {
    throw new Error("Incomplete sitemap aggregate batch");
  }
  const row = typedRow<{ lastmod?: string | null; n?: number }>(result.rows);
  return { count: Number(row?.n ?? 0), lastmod: row?.lastmod ?? undefined };
}

async function readSitemapSnapshot(indexStatements: InStatement[] = []) {
  const db = await getDb();
  const statements = [
    {
      sql: `select count(*) as n,
                   nullif(max(coalesce(max(max(coalesce(findings.video_squared_at, ''),
                           coalesce(seen.changed_at, findings.updated_at, ''), findings.added_at)), ''),
                     coalesce((select version.changed_at from search_page_versions version
                       where version.kind = 'log' and (
                         exists (select 1 from findings f join tracks t on t.track_id = f.track_id
                                 where f.log_id = version.subject_id)
                         or exists (select 1 from mixtapes m where m.log_id = version.subject_id
                                    and m.status = 'published' and m.added_at is not null)
                       ) order by version.changed_at desc limit 1), '')), '') as lastmod
            from findings cross join tracks on tracks.track_id = findings.track_id
            left join search_page_versions seen on seen.kind = 'log' and seen.subject_id = findings.log_id
            where findings.log_id is not null`,
    },
    {
      sql: `select count(*) as n,
                   max(max(coalesce(set_video_at, ''), coalesce(seen.changed_at, updated_at, ''), added_at)) as lastmod
            from mixtapes
            left join search_page_versions seen on seen.kind = 'log' and seen.subject_id = mixtapes.log_id
            where status = 'published' and log_id is not null and added_at is not null`,
    },
    artistSitemapLastmodStatement(ARTIST_INDEX_MIN_FINDINGS),
    labelSitemapLastmodStatement(LABEL_INDEX_MIN_TRACKS),
    albumSitemapLastmodStatement(ALBUM_INDEX_MIN_TRACKS),
    LOGBOOK_STATS,
    indexableGalaxyCountStatement(GALAXY_INDEX_MIN_FINDINGS),
    ...indexStatements,
  ];
  const [results, mixDepth] = await Promise.all([db.batch(statements, "read"), getMixChainDepth()]);
  const [finding, mixtape, artist, label, album, book, galaxy, ...index] = results;
  const findings = aggregate(finding);
  const mixtapes = aggregate(mixtape);
  const logs = {
    count: findings.count + mixtapes.count,
    lastmod: freshest([findings.lastmod, mixtapes.lastmod]),
  };
  const artistLastmod = aggregate(artist).lastmod;
  const labelLastmod = aggregate(label).lastmod;
  const albumLastmod = aggregate(album).lastmod;
  const logbook = aggregate(book);
  const galaxyCount = aggregate(galaxy).count;
  const pages: SitemapPages = {
    galaxiesOpen: galaxyCount > 0,
    latest: freshest([logs.lastmod, artistLastmod, logbook.lastmod, labelLastmod, albumLastmod]),
    logbookLatest: logbook.lastmod,
    mixOpen: mixDepth.open,
  };

  return { albumLastmod, artistLastmod, galaxyCount, index, labelLastmod, logbook, logs, pages };
}

export async function purgeArtistSitemapCachesNow(): Promise<void> {
  const total = await countIndexableArtists();
  const shards = Math.max(1, Math.ceil(total / SITEMAP_MAX_URLS));
  const paths = ["/sitemap.xml"];

  for (let page = 1; page <= shards; page += 1) {
    paths.push(shardPath("artists", page));
  }

  await purgePathsNow(paths);
}

export async function collectSitemapIndexStats(): Promise<SitemapIndexStats> {
  const snapshot = await readSitemapSnapshot([
    indexableArtistCountStatement(),
    indexableHubCountStatement(LABELS_HUB_QUERY),
    indexableHubCountStatement(ALBUMS_HUB_QUERY),
    trackSitemapLastmodStatement(),
    galaxySitemapLastmodStatement(GALAXY_INDEX_MIN_FINDINGS),
  ]);
  const [artists, labels, albums, tracks, galaxies] = snapshot.index;

  return {
    albums: { count: aggregate(albums).count, lastmod: snapshot.albumLastmod },
    artists: { count: aggregate(artists).count, lastmod: snapshot.artistLastmod },
    docs: { count: readDocs().length, lastmod: freshest(readDocs().map((page) => page.lastmod)) },
    findings: snapshot.logs,
    galaxies: { count: snapshot.galaxyCount, lastmod: aggregate(galaxies).lastmod },
    labels: { count: aggregate(labels).count, lastmod: snapshot.labelLastmod },
    logbook: snapshot.logbook,
    pages: sitemapPagesStats(snapshot.pages),
    tracks: { lastmod: aggregate(tracks).lastmod },
  };
}

async function sitemapWindowCount(kind: SitemapSqlWindowedKind): Promise<number> {
  switch (kind) {
    case "albums":
      return countIndexableAlbums();
    case "artists":
      return countIndexableArtists();
    case "labels":
      return countIndexableLabels();
    case "logbook": {
      const db = await getDb();
      return aggregate(await db.execute(LOGBOOK_STATS)).count;
    }
  }
}

async function readSitemapBoundary(
  kind: SitemapSqlWindowedKind,
  limit: number,
  after?: string,
): Promise<{ boundary: string | undefined; count: number }> {
  const db = await getDb();
  const result = await db.execute(sitemapBoundaryStatement(kind, limit, after));
  const row = typedRows<{ boundary: number | string | null; n: number }>(result.rows)[0];

  return {
    boundary:
      row?.boundary === null || row?.boundary === undefined ? undefined : String(row.boundary),
    count: Number(row?.n ?? 0),
  };
}

async function resolveSitemapWindow(
  kind: SitemapSqlWindowedKind,
  page: number,
  pageSize: number,
): Promise<{ after?: string; pastEnd: boolean }> {
  if (page < 1 || pageSize < 1) {
    return { pastEnd: true };
  }

  if (page === 1) {
    return { pastEnd: false };
  }

  const total = await sitemapWindowCount(kind);

  if ((page - 1) * pageSize >= total) {
    return { pastEnd: true };
  }

  let after: string | undefined;
  let currentPage = 1;

  while (currentPage < page) {
    const boundary = await readSitemapBoundary(kind, pageSize, after);

    if (boundary.count < pageSize || boundary.boundary === undefined) {
      return { pastEnd: true };
    }

    after = boundary.boundary;
    currentPage += 1;
  }

  return { after, pastEnd: false };
}

export async function collectSitemapBag(
  kind: SitemapKind,
  page = 1,
  pageSize = SITEMAP_MAX_URLS,
): Promise<SitemapBags> {
  switch (kind) {
    case "albums": {
      const window = await resolveSitemapWindow("albums", page, pageSize);
      return {
        ...EMPTY_SITEMAP_BAGS,
        albums: window.pastEnd ? [] : await readAlbums({ after: window.after, limit: pageSize }),
      };
    }

    case "artists": {
      const window = await resolveSitemapWindow("artists", page, pageSize);
      return {
        ...EMPTY_SITEMAP_BAGS,
        artists: window.pastEnd ? [] : await readArtists({ after: window.after, limit: pageSize }),
      };
    }

    case "docs":
      return { ...EMPTY_SITEMAP_BAGS, docs: readDocs() };

    case "findings":
      return { ...EMPTY_SITEMAP_BAGS, logs: await readLogPages() };

    case "galaxies":
      return { ...EMPTY_SITEMAP_BAGS, galaxies: await readGalaxies() };

    case "labels": {
      const window = await resolveSitemapWindow("labels", page, pageSize);
      return {
        ...EMPTY_SITEMAP_BAGS,
        labels: window.pastEnd ? [] : await readLabels({ after: window.after, limit: pageSize }),
      };
    }

    case "logbook": {
      const window = await resolveSitemapWindow("logbook", page, pageSize);
      return {
        ...EMPTY_SITEMAP_BAGS,
        logbook: window.pastEnd ? [] : await readLogbook({ after: window.after, limit: pageSize }),
      };
    }

    case "pages":
      return { ...EMPTY_SITEMAP_BAGS, pages: (await readSitemapSnapshot()).pages };

    case "tracks":
      return { ...EMPTY_SITEMAP_BAGS, tracks: await listTrackSitemapRows(page) };
  }
}

export const SITEMAP_HEADERS = {
  "Cache-Control": SITEMAP_CACHE_POLICY.cacheControl,
  "Content-Type": "application/xml; charset=utf-8",
} as const;
