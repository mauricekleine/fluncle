import { expect, test } from "bun:test";
import { createClient } from "@libsql/client";
import { loadCatalogue, safePurgeArtists } from "./lib";

test("enabled label identity protects artists from purge", async () => {
  const db = createClient({ concurrency: 1, url: ":memory:" });
  await db.batch([
    "create table labels (id text, slug text, name text, seed_state text)",
    "create table tracks (track_id text, label text, label_id text, title text, album_id text)",
    "create table track_artists (artist_id text, track_id text)",
    "create table findings (track_id text)",
    "create table artists (id text, name text, slug text, spotify_url text)",
    "create table albums (id text, name text)",
    "insert into labels values ('enabled', 'redemption-records', 'Rédemption Records', 'enabled'), ('disabled', 'other', 'Other', 'disabled')",
    "insert into tracks values ('enabled-track', 'Rédemption Records', null, null, null), ('disabled-track', 'Other', 'disabled', null, null)",
    "insert into track_artists values ('artist', 'enabled-track'), ('artist', 'disabled-track')",
  ]);
  const cat = await loadCatalogue(db);
  const enabledTrack = cat.trackById.get("enabled-track");
  if (!enabledTrack) {
    throw new Error("Missing enabled track");
  }
  expect(cat.trackEnabled(enabledTrack)).toBe(true);
  expect(safePurgeArtists(cat).has("artist")).toBe(false);
  expect(cat.trackEnabled({ label: "Other", label_id: "enabled" })).toBe(true);
  expect(cat.trackDisabled({ label: "Rédemption Records", label_id: "disabled" })).toBe(true);
  expect(cat.trackEnabled({ label: "Rédemption Records", label_id: "unknown" })).toBe(false);
  db.close();
});
