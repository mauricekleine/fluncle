import { logPageUrl, siteUrl } from "../fluncle-links";
import { bestAlbumCoverUrl } from "../media";
import { mixtapeCoverUrl, mixtapeDisplayTitle } from "../mixtapes";
import { parseArtistsJson } from "./artists";
import { getDb, typedRows } from "./db";

export const SYNDICATION_FEED_LIMIT = 25;

type SyndicationFeedRow = {
  added_at: string;
  album_image_key: string | null;
  album_image_state: string | null;
  album_image_updated_at: string | null;
  album_image_url: string | null;
  artists_json: string;
  item_type: "finding" | "mixtape";
  log_id: string | null;
  note: string | null;
  spotify_url: string | null;
  title: string;
  track_id: string;
};

export type SyndicationFeedItem = {
  addedAt: string;
  imageUrl?: string;
  itemType: "finding" | "mixtape";
  link: string;
  note?: string;
  spotifyUrl?: string;
  title: string;
  trackId: string;
};

function toSyndicationFeedItem(row: SyndicationFeedRow): SyndicationFeedItem {
  const isMixtape = row.item_type === "mixtape";
  const imageUrl = isMixtape
    ? row.log_id
      ? mixtapeCoverUrl(row.log_id)
      : undefined
    : bestAlbumCoverUrl({
        imageKey: row.album_image_key,
        imageState: row.album_image_state,
        imageUpdatedAt: row.album_image_updated_at,
        spotifyUrl: row.album_image_url,
      });

  return {
    addedAt: row.added_at,
    imageUrl,
    itemType: row.item_type,
    link: row.log_id ? logPageUrl(row.log_id) : (row.spotify_url ?? siteUrl),
    note: row.note?.trim() || undefined,
    spotifyUrl: row.spotify_url ?? undefined,
    title: isMixtape
      ? mixtapeDisplayTitle(row.title)
      : `${parseArtistsJson(row.artists_json).join(", ")} — ${row.title}`,
    trackId: row.track_id,
  };
}

export async function listSyndicationFeedItems(
  limit: number = SYNDICATION_FEED_LIMIT,
): Promise<SyndicationFeedItem[]> {
  const db = await getDb();
  const result = await db.execute({
    args: [limit],
    sql: `select * from (
      select
        'finding' as item_type,
        tracks.track_id,
        findings.log_id,
        tracks.spotify_url,
        tracks.album_image_url,
        albums.image_key as album_image_key,
        albums.image_state as album_image_state,
        albums.image_updated_at as album_image_updated_at,
        tracks.title,
        tracks.artists_json,
        findings.note,
        findings.added_at
      from findings
        join tracks on tracks.track_id = findings.track_id
        left join albums on albums.id = tracks.album_id
      union all
      select
        'mixtape' as item_type,
        log_id as track_id,
        log_id,
        null as spotify_url,
        null as album_image_url,
        null as album_image_key,
        null as album_image_state,
        null as album_image_updated_at,
        title,
        '["Fluncle"]' as artists_json,
        note,
        added_at
      from mixtapes
      where status = 'published' and log_id is not null and added_at is not null
    )
      order by added_at desc, track_id desc
      limit ?`,
  });

  return typedRows<SyndicationFeedRow>(result.rows).map(toSyndicationFeedItem);
}
