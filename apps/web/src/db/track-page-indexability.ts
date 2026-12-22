import { catalogueTrackPublicWhere } from "./public-track-visibility";

function column(table: string | undefined, name: string): string {
  return table === undefined ? name : `${table}.${name}`;
}

export function trackPageIdentityWhere(table?: string): string {
  return `trim(${column(table, "title")}) <> ''
      and ${column(table, "artists_json")} is not null and trim(${column(table, "artists_json")}) not in ('', '[]')
      and ${column(table, "dismissed_at")} is null`;
}

export function trackPageIndexableWhere(table?: string): string {
  return `${column(table, "is_catalogue")} = 1
      and ${column(table, "duplicate_of_track_id")} is null
      and ${trackPageIdentityWhere(table)}
      and ${column(table, "album_id")} is not null
      and ${column(table, "release_date")} is not null
      and ${column(table, "album_image_url")} is not null
      and (${column(table, "spotify_url")} is not null or ${column(table, "apple_music_url")} is not null)
      and ${catalogueTrackPublicWhere(table)}`;
}
