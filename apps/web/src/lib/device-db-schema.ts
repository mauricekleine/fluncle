export const DEVICE_DB_COLUMNS = {
  albums: [
    "id",
    "name",
    "slug",
    "apple_album_id",
    "artwork_bg_color",
    "artwork_height",
    "artwork_text_color1",
    "artwork_text_color2",
    "artwork_text_color3",
    "artwork_text_color4",
    "artwork_url_template",
    "artwork_width",
    "bio",
    "certified_finding_count",
    "created_at",
    "record_label_raw",
    "release_group_mbid",
    "renderable_track_count",
    "upc",
    "updated_at",
  ],
  artists: [
    "id",
    "name",
    "slug",
    "bio",
    "certified_finding_count",
    "created_at",
    "discogs_url",
    "image_url",
    "lastfm_url",
    "mbid",
    "renderable_track_count",
    "spotify_artist_id",
    "spotify_url",
    "updated_at",
    "wikidata_qid",
  ],
  findings: [
    "track_id",
    "log_id",
    "added_at",
    "updated_at",
    "note",
    "observation_alignment_json",
    "observation_audio_url",
    "observation_duration_ms",
    "observation_generated_at",
    "video_grain",
    "video_model",
    "video_model_reasoning",
    "video_palette",
    "video_plate_subject",
    "video_register",
    "video_squared_at",
    "video_structure",
    "video_url",
    "video_vehicle",
  ],
  labels: [
    "id",
    "name",
    "slug",
    "bio",
    "certified_finding_count",
    "created_at",
    "discogs_label_id",
    "founded_location",
    "founding_date",
    "mb_label_id",
    "parent_label_id",
    "renderable_track_count",
    "updated_at",
  ],
  track_artists: ["track_id", "artist_id", "position", "role"],
  tracks: [
    "track_id",
    "spotify_url",
    "spotify_uri",
    "title",
    "artists_json",
    "album",
    "album_id",
    "album_image_url",
    "apple_music_url",
    "bpm",
    "duration_ms",
    "in_master_id",
    "in_release_id",
    "is_catalogue",
    "isrc",
    "key",
    "label",
    "label_id",
    "mb_recording_id",
    "popularity",
    "preview_url",
    "release_date",
  ],
} as const;

export type DeviceSourceTable = keyof typeof DEVICE_DB_COLUMNS;

export const DEVICE_DB_PRIMARY_KEYS: Record<DeviceSourceTable, readonly string[]> = {
  albums: ["id"],
  artists: ["id"],
  findings: ["track_id"],
  labels: ["id"],
  track_artists: ["track_id", "artist_id"],
  tracks: ["track_id"],
};

export const DEVICE_SOURCE_TABLES = [
  "tracks",
  "findings",
  "artists",
  "labels",
  "albums",
  "track_artists",
] as const satisfies readonly DeviceSourceTable[];

export const DEVICE_SYNC_META_COLUMNS = [
  "schema_version",
  "cut_name",
  "derived_at",
  "source_watermark",
] as const;

export const DEVICE_DB_SCHEMA_VERSION = 1;

export const BANNED_DEVICE_COLUMN_PATTERNS = [
  { name: "embedding", pattern: /embedding/i },
  { name: "vector", pattern: /vector/i },
  { name: "token", pattern: /token/i },
  { name: "secret", pattern: /secret/i },
  { name: "email", pattern: /email/i },
  {
    name: "storage key",
    pattern: /(?:^|_)(?:archive|audio|capture|image|object|r2|storage)_key(?:_|$)/i,
  },
] as const;

export type DeviceDbIndex = {
  columns: readonly string[];
  name: string;
  table: DeviceSourceTable;
  unique?: boolean;
};

export const DEVICE_DB_INDEXES: readonly DeviceDbIndex[] = [
  { columns: ["album_id"], name: "device_tracks_album_id_idx", table: "tracks" },
  { columns: ["label_id"], name: "device_tracks_label_id_idx", table: "tracks" },
  { columns: ["is_catalogue"], name: "device_tracks_is_catalogue_idx", table: "tracks" },
  { columns: ["release_date"], name: "device_tracks_release_date_idx", table: "tracks" },
  {
    columns: ["log_id"],
    name: "device_findings_log_id_idx",
    table: "findings",
    unique: true,
  },
  { columns: ["added_at"], name: "device_findings_added_at_idx", table: "findings" },
  { columns: ["slug"], name: "device_artists_slug_idx", table: "artists", unique: true },
  { columns: ["slug"], name: "device_labels_slug_idx", table: "labels", unique: true },
  { columns: ["parent_label_id"], name: "device_labels_parent_id_idx", table: "labels" },
  { columns: ["slug"], name: "device_albums_slug_idx", table: "albums", unique: true },
  {
    columns: ["track_id"],
    name: "device_track_artists_track_id_idx",
    table: "track_artists",
  },
  {
    columns: ["artist_id"],
    name: "device_track_artists_artist_id_idx",
    table: "track_artists",
  },
];

export function quoteDeviceDbIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export type DeviceDbClosureCheck = {
  edge: string;
  sql: string;
};

export function deviceDbClosureChecksSql(schemaName = "main"): readonly DeviceDbClosureCheck[] {
  const schema = quoteDeviceDbIdentifier(schemaName);
  const table = (name: DeviceSourceTable) => `${schema}.${quoteDeviceDbIdentifier(name)}`;

  return [
    {
      edge: "findings.track_id -> tracks.track_id",
      sql: `SELECT count(*) AS count FROM ${table("findings")} AS child
        LEFT JOIN ${table("tracks")} AS parent ON parent.track_id = child.track_id
        WHERE parent.track_id IS NULL`,
    },
    {
      edge: "track_artists.track_id -> tracks.track_id",
      sql: `SELECT count(*) AS count FROM ${table("track_artists")} AS child
        LEFT JOIN ${table("tracks")} AS parent ON parent.track_id = child.track_id
        WHERE parent.track_id IS NULL`,
    },
    {
      edge: "track_artists.artist_id -> artists.id",
      sql: `SELECT count(*) AS count FROM ${table("track_artists")} AS child
        LEFT JOIN ${table("artists")} AS parent ON parent.id = child.artist_id
        WHERE parent.id IS NULL`,
    },
    {
      edge: "tracks.album_id -> albums.id",
      sql: `SELECT count(*) AS count FROM ${table("tracks")} AS child
        LEFT JOIN ${table("albums")} AS parent ON parent.id = child.album_id
        WHERE child.album_id IS NOT NULL AND parent.id IS NULL`,
    },
    {
      edge: "tracks.label_id -> labels.id",
      sql: `SELECT count(*) AS count FROM ${table("tracks")} AS child
        LEFT JOIN ${table("labels")} AS parent ON parent.id = child.label_id
        WHERE child.label_id IS NOT NULL AND parent.id IS NULL`,
    },
    {
      edge: "labels.parent_label_id -> labels.id",
      sql: `SELECT count(*) AS count FROM ${table("labels")} AS child
        LEFT JOIN ${table("labels")} AS parent ON parent.id = child.parent_label_id
        WHERE child.parent_label_id IS NOT NULL AND parent.id IS NULL`,
    },
  ];
}
