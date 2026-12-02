import { listedArtistWhere } from "../../src/lib/artist-visibility";
import {
  DEVICE_DB_COLUMNS,
  DEVICE_DB_PRIMARY_KEYS,
  type DeviceSourceTable,
  quoteDeviceDbIdentifier,
} from "../../src/lib/device-db-schema";

export type DeviceDbCut = "anchored" | "certified" | "full";

export type DeviceDbSqliteColumn = {
  cid: number;
  dflt_value: null | string;
  name: string;
  notnull: 0 | 1;
  pk: number;
  type: string;
};

export const DEVICE_SELECTED_TRACKS_TABLE = "device_selected_track_ids";

function declaredType(type: string, table: string, column: string): string {
  const normalized = type.trim().toUpperCase();

  if (normalized.includes("INT")) {
    return "INTEGER";
  }
  if (normalized.includes("CHAR") || normalized.includes("CLOB") || normalized.includes("TEXT")) {
    return "TEXT";
  }
  if (normalized.includes("REAL") || normalized.includes("FLOA") || normalized.includes("DOUB")) {
    return "REAL";
  }
  if (normalized === "" || normalized.includes("BLOB")) {
    return "BLOB";
  }
  if (normalized.includes("NUM") || normalized.includes("DEC") || normalized.includes("BOOL")) {
    return "NUMERIC";
  }

  throw new Error(`Unsupported declared type for ${table}.${column}: ${type}`);
}

export function createDeviceTableSql(
  table: DeviceSourceTable,
  sourceColumns: readonly DeviceDbSqliteColumn[],
): string {
  const byName = new Map(sourceColumns.map((column) => [column.name, column]));
  const definitions: string[] = [];

  for (const name of DEVICE_DB_COLUMNS[table]) {
    const column = byName.get(name);

    if (!column) {
      throw new Error(`Source column is missing: ${table}.${name}`);
    }

    definitions.push(
      `${quoteDeviceDbIdentifier(name)} ${declaredType(column.type, table, name)}${
        column.notnull === 1 ? " NOT NULL" : ""
      }`,
    );
  }

  const primaryKey = sourceColumns
    .filter(
      (column) => column.pk > 0 && DEVICE_DB_COLUMNS[table].some((name) => name === column.name),
    )
    .sort((left, right) => left.pk - right.pk)
    .map((column) => quoteDeviceDbIdentifier(column.name));

  if (primaryKey.length > 0) {
    definitions.push(`PRIMARY KEY (${primaryKey.join(", ")})`);
  }

  return `CREATE TABLE main.${quoteDeviceDbIdentifier(table)} (${definitions.join(", ")})`;
}

function selectedTracksWhere(cut: DeviceDbCut, recEligibleWhere: string): string {
  if (cut === "certified") {
    return "f.track_id is not null";
  }
  if (cut === "anchored") {
    return `f.track_id is not null or (${recEligibleWhere})`;
  }

  return `f.track_id is not null
    or (t.dismissed_at is null and t.duplicate_of_track_id is null)`;
}

export function materializeSelectedTrackIdsSql(
  cut: DeviceDbCut,
  recEligibleWhere: string,
  sourceSchema: "main" | "source" = "source",
): readonly string[] {
  const schema = quoteDeviceDbIdentifier(sourceSchema);
  const selected = quoteDeviceDbIdentifier(DEVICE_SELECTED_TRACKS_TABLE);

  return [
    `CREATE TEMP TABLE ${selected} (
      ${quoteDeviceDbIdentifier("track_id")} TEXT NOT NULL PRIMARY KEY
    ) WITHOUT ROWID`,
    `INSERT INTO temp.${selected} (${quoteDeviceDbIdentifier("track_id")})
      SELECT t.${quoteDeviceDbIdentifier("track_id")}
      FROM ${schema}.${quoteDeviceDbIdentifier("tracks")} AS t
      LEFT JOIN ${schema}.${quoteDeviceDbIdentifier("findings")} AS f
        ON f.track_id = t.track_id
      LEFT JOIN ${schema}.${quoteDeviceDbIdentifier("track_embeddings")} AS emb
        ON emb.track_id = t.track_id
      WHERE ${selectedTracksWhere(cut, recEligibleWhere)}
      ORDER BY t.${quoteDeviceDbIdentifier("track_id")}`,
  ];
}

function selectedSourceSql(
  table: DeviceSourceTable,
  cut: DeviceDbCut,
  sourceSchema: "main" | "source",
): string {
  const schema = quoteDeviceDbIdentifier(sourceSchema);
  const sourceTable = `${schema}.${quoteDeviceDbIdentifier(table)}`;
  const selected = `temp.${quoteDeviceDbIdentifier(DEVICE_SELECTED_TRACKS_TABLE)}`;

  const listedArtist = (alias: string) => listedArtistWhere(alias, `${schema}.`);

  if (table === "track_artists") {
    return `SELECT source_row.*
      FROM ${sourceTable} AS source_row
      JOIN ${selected} AS selected ON selected.track_id = source_row.track_id
      WHERE EXISTS (
        SELECT 1
        FROM ${schema}.${quoteDeviceDbIdentifier("artists")} AS edge_artist
        WHERE edge_artist.id = source_row.artist_id AND ${listedArtist("edge_artist")}
      )`;
  }

  if (table === "tracks" || table === "findings") {
    return `SELECT source_row.*
      FROM ${sourceTable} AS source_row
      JOIN ${selected} AS selected ON selected.track_id = source_row.track_id`;
  }

  if (table === "artists") {
    return cut === "full"
      ? `SELECT source_row.* FROM ${sourceTable} AS source_row
         WHERE ${listedArtist("source_row")}`
      : `SELECT source_row.*
      FROM ${sourceTable} AS source_row
      WHERE source_row.id IN (
        SELECT track_artist.artist_id
        FROM ${schema}.${quoteDeviceDbIdentifier("track_artists")} AS track_artist
        JOIN ${selected} AS selected ON selected.track_id = track_artist.track_id
      ) AND ${listedArtist("source_row")}`;
  }

  if (cut === "full") {
    return `SELECT source_row.* FROM ${sourceTable} AS source_row`;
  }

  if (table === "labels") {
    return `WITH RECURSIVE selected_labels(id) AS (
        SELECT track.label_id
        FROM ${schema}.${quoteDeviceDbIdentifier("tracks")} AS track
        JOIN ${selected} AS selected ON selected.track_id = track.track_id
        WHERE track.label_id IS NOT NULL
        UNION
        SELECT label.parent_label_id
        FROM ${schema}.${quoteDeviceDbIdentifier("labels")} AS label
        JOIN selected_labels AS child ON child.id = label.id
        WHERE label.parent_label_id IS NOT NULL
      )
      SELECT source_row.*
      FROM ${sourceTable} AS source_row
      JOIN selected_labels AS selected_label ON selected_label.id = source_row.id`;
  }

  return `SELECT source_row.*
    FROM ${sourceTable} AS source_row
    WHERE source_row.id IN (
      SELECT track.album_id
      FROM ${schema}.${quoteDeviceDbIdentifier("tracks")} AS track
      JOIN ${selected} AS selected ON selected.track_id = track.track_id
      WHERE track.album_id IS NOT NULL
    )`;
}

export function selectDeviceRowsSql(
  table: DeviceSourceTable,
  cut: DeviceDbCut,
  sourceSchema: "main" | "source" = "source",
): string {
  const projection = DEVICE_DB_COLUMNS[table]
    .map((column) => `source_row.${quoteDeviceDbIdentifier(column)}`)
    .join(", ");
  const order = DEVICE_DB_PRIMARY_KEYS[table]
    .map((column) => `source_row.${quoteDeviceDbIdentifier(column)}`)
    .join(", ");
  const selectedSql = selectedSourceSql(table, cut, sourceSchema).replace(
    "SELECT source_row.*",
    `SELECT ${projection}`,
  );

  return `${selectedSql}
    ORDER BY ${order}`;
}

export function insertDeviceTableSql(table: DeviceSourceTable, cut: DeviceDbCut): string {
  const columns = DEVICE_DB_COLUMNS[table];

  return `INSERT INTO main.${quoteDeviceDbIdentifier(table)} (${columns
    .map(quoteDeviceDbIdentifier)
    .join(", ")})
    ${selectDeviceRowsSql(table, cut)}`;
}
