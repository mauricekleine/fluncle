import { type Client } from "@libsql/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { collectSitemapBag } from "./sitemap-data";
import { collectTrackSitemapRows, observeTrackPages } from "./sitemap-test-kit";
import { SITEMAP_TRACK_SHARDS } from "../sitemap";
import {
  createIntegrationDb,
  seedAlbum,
  seedArtist,
  seedCatalogueTrack,
  seedEmbedding,
  seedTrack,
} from "./integration-db";
import { EMBEDDING_DIMS } from "./embedding";
import { vectorFallbackCandidateLimitSql } from "./vector-fallback";
import {
  listSonicNeighbours as listSonicNeighboursLive,
  readTrackDestination,
  sonicNeighbourScanStatement,
  trackSitemapShardStatements,
} from "./track-page";
import { catalogueTracksByArtistStatement, listCatalogueTracksByArtist } from "./tracks";
import { sameAsUrls } from "../track-page";
import {
  optionalSonicNeighbours,
  resolveTrackPageData,
  TRACK_SIBLING_LIMIT,
  trackSiblingBands,
} from "../../routes/-track-page-data";
import { bestAlbumCoverUrl } from "../media";
import { LONG_FORM_MS } from "../catalogue-eligibility";

const isSonarTrackEnabled = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
const searchSonar = vi.hoisted(() => vi.fn());

vi.mock("./sonar-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sonar-config")>()),
  isSonarTrackEnabled,
}));

vi.mock("./sonar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sonar")>();

  return { ...actual, searchSonar };
});

function listSonicNeighbours(trackId: string, limit?: number) {
  return listSonicNeighboursLive(trackId, limit, { allowBoundedSql: true });
}

let db: Client;

vi.mock("./db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db")>();

  return { ...actual, getDb: () => Promise.resolve(db) };
});

const CERTIFIED = "certified-track-1";
const RICH = "mb_rich-uncertified-1";
const THIN = "mb_thin-uncertified-1";
const SOURCELESS = "mb_sourceless-1";
const DUPLICATE = "mb_duplicate-twin-1";
const NON_EMBEDDED_EARLY = "aa-non-embedded-neighbour";
const EMBEDDED_EARLY = "bb-embedded-neighbour";
const EMBEDDED_NEXT = "cc-embedded-neighbour";

async function submittedAfterWalk() {
  await observeTrackPages();

  return collectTrackSitemapRows();
}

async function makeEvidenceRich(trackId: string): Promise<void> {
  await db.execute(`insert or ignore into artists
    (id, name, slug, renderable_track_count, created_at, updated_at)
    values ('sitemap-artist', 'Sitemap Artist', 'sitemap-artist', 200, '2026-01-01', '2026-01-01')`);
  await db.execute({
    args: [trackId],
    sql: `insert or ignore into track_artists (track_id, artist_id, position)
          values (?, 'sitemap-artist', 1)`,
  });
  await db.execute({
    args: [trackId],
    sql: `update tracks
             set album_id = 'album-signal',
                 album = 'Signal Bloom',
                 release_date = '2026-04-02',
                 album_image_url = 'https://i.scdn.co/image/rich-cover',
                 apple_music_url = 'https://music.apple.com/us/album/x/1?i=2',
                 isrc = 'GBTEST2600001',
                 bpm = 174,
                 key = 'F minor'
           where track_id = ?`,
  });
}

beforeEach(async () => {
  db = await createIntegrationDb();
  isSonarTrackEnabled.mockReset();
  isSonarTrackEnabled.mockResolvedValue(false);
  searchSonar.mockReset();

  await seedAlbum(db, { id: "album-signal", name: "Signal Bloom", slug: "signal-bloom" });

  await seedTrack(db, {
    addedAt: "2026-05-01T10:00:00.000Z",
    artists: ["Nova Kestrel"],
    logId: "701.1.0A",
    title: "Synthetic Aurora",
    trackId: CERTIFIED,
  });
  await makeEvidenceRich(CERTIFIED);

  await seedCatalogueTrack(db, {
    artists: ["Ashen Relay"],
    label: "Driftwave Audio",
    title: "Undertow Ledger",
    trackId: RICH,
  });
  await makeEvidenceRich(RICH);

  await seedCatalogueTrack(db, {
    artists: ["Quiet Cartel"],
    title: "Ferrite Bloom",
    trackId: THIN,
  });

  await seedCatalogueTrack(db, {
    artists: ["Sable Lung"],
    title: "Paper Lantern Riot",
    trackId: SOURCELESS,
  });
  await db.execute({
    args: [SOURCELESS],
    sql: `update tracks set spotify_uri = null, spotify_url = null where track_id = ?`,
  });
});

describe("the certified track (shape 1)", () => {
  it("keeps a long finding at its coordinate", async () => {
    await db.execute({
      args: [LONG_FORM_MS, CERTIFIED],
      sql: `update tracks set duration_ms = ? where track_id = ?`,
    });

    expect(await resolveTrackPageData(CERTIFIED)).toStrictEqual({
      logId: "701.1.0A",
      status: "redirect",
    });
  });

  it("keeps a spoken-word finding at its coordinate", async () => {
    await db.execute({
      args: [CERTIFIED],
      sql: `update tracks set title = title || ' (Interview)' where track_id = ?`,
    });

    expect(await resolveTrackPageData(CERTIFIED)).toStrictEqual({
      logId: "701.1.0A",
      status: "redirect",
    });
  });

  it("resolves to its coordinate, and never to a page of its own", async () => {
    const data = await resolveTrackPageData(CERTIFIED);

    expect(data).toStrictEqual({ logId: "701.1.0A", status: "redirect" });
  });

  it("is excluded from the tracks sitemap child, however much evidence it carries", async () => {
    const submitted = await submittedAfterWalk();

    expect(submitted.map((row) => row.trackId)).not.toContain(CERTIFIED);
  });
});

describe("the evidence-rich uncertified track (shape 2)", () => {
  it("hides a long catalogue row from its destination and the track sitemap", async () => {
    await db.execute({
      args: [LONG_FORM_MS, RICH],
      sql: `update tracks set duration_ms = ? where track_id = ?`,
    });

    const [data, submitted] = await Promise.all([resolveTrackPageData(RICH), submittedAfterWalk()]);

    expect(data).toStrictEqual({ status: "missing" });
    expect(submitted.map((entry) => entry.trackId)).not.toContain(RICH);
  });

  it("hides a spoken-word catalogue row from its destination and the track sitemap", async () => {
    const before = await submittedAfterWalk();
    expect(before.map((entry) => entry.trackId)).toContain(RICH);

    await db.execute({
      args: [RICH],
      sql: `update tracks set title = title || ' (Commentary)' where track_id = ?`,
    });

    const [data, submitted] = await Promise.all([resolveTrackPageData(RICH), submittedAfterWalk()]);

    expect(data).toStrictEqual({ status: "missing" });
    expect(submitted.map((entry) => entry.trackId)).not.toContain(RICH);
  });

  it("serves a page carrying every fact the archive holds for it", async () => {
    const data = await resolveTrackPageData(RICH);

    expect(data.status).toBe("found");

    if (data.status !== "found") {
      return;
    }

    expect(data.track).toMatchObject({
      album: { name: "Signal Bloom", slug: "signal-bloom" },
      bpm: 174,
      isrc: "GBTEST2600001",
      key: "F minor",
      label: { name: "Driftwave Audio" },
      previewable: true,
      releaseDate: "2026-04-02",
      title: "Undertow Ledger",
      trackId: RICH,
    });
    expect(data.track.artists.map((artist) => artist.name)).toStrictEqual(["Ashen Relay"]);
    expect(data.track.albumImageUrl).toBeDefined();
  });

  it("offers both outbound destinations the archive stores, and no invented one", async () => {
    const data = await resolveTrackPageData(RICH);

    expect(data.status === "found" && data.track.listen).toStrictEqual([
      { href: `https://open.spotify.com/track/${RICH}`, kind: "spotify" },
      { href: "https://music.apple.com/us/album/x/1?i=2", kind: "apple" },
    ]);
  });

  it("submits an indexable track credited to an established listed artist", async () => {
    const row = await readTrackDestination(RICH);
    const submitted = await submittedAfterWalk();

    expect(row.kind === "found" && row.track.indexable).toBe(true);
    expect(submitted.map((entry) => entry.trackId)).toContain(RICH);
  });

  it("keeps below-floor pages indexable while sitemap membership follows durable artist depth", async () => {
    for (const [depth, expected] of [
      [199, false],
      [200, true],
      [201, true],
    ] as const) {
      await db.execute({
        args: [depth],
        sql: "update artists set renderable_track_count = ? where id = 'sitemap-artist'",
      });
      const row = await readTrackDestination(RICH);
      const submitted = await submittedAfterWalk();
      expect(row.kind === "found" && row.track.indexable).toBe(true);
      expect(submitted.some((entry) => entry.trackId === RICH)).toBe(expected);
    }
  });

  it("requires a listed established credit and counts multiple qualifying credits once", async () => {
    await db.execute("delete from track_artists where track_id = 'mb_rich-uncertified-1'");
    expect((await readTrackDestination(RICH)).kind).toBe("found");
    expect(await submittedAfterWalk()).toEqual([]);
    await db.execute(`update artists set mbid = '11111111-1111-4111-8111-111111111111'
      where id = 'sitemap-artist'`);
    await db.execute(`insert into artist_rules
      (id, artist_mbid, artist_name, verdict, source, created_at, updated_at)
      values ('unlisted', '11111111-1111-4111-8111-111111111111', 'Ashen Relay', 'unlisted', 'operator', '2026-01-01', '2026-01-01')`);
    await db.execute(`insert into track_artists (track_id, artist_id, position)
      values ('mb_rich-uncertified-1', 'sitemap-artist', 0)`);
    expect(await submittedAfterWalk()).toEqual([]);
    for (const id of ["listed-one", "listed-two"]) {
      await db.execute({
        args: [id, id],
        sql: `insert into artists (id, name, slug, renderable_track_count, created_at, updated_at)
          values (?, 'Listed', ?, 200, '2026-01-01', '2026-01-01')`,
      });
      await db.execute({
        args: [RICH, id],
        sql: "insert into track_artists (track_id, artist_id, position) values (?, ?, 1)",
      });
    }
    await db.execute(`update tracks set bpm = null, key = null, isrc = null,
      preview_url = null, analyzed_at = null where track_id = 'mb_rich-uncertified-1'`);
    const submitted = await submittedAfterWalk();
    expect(submitted.map((entry) => entry.trackId)).toEqual([RICH]);
  });

  it("submits each listening-destination shape once and excludes the source-less shape", async () => {
    const spotifyOnly = "spotify-only-indexable";
    const appleOnly = "apple-only-indexable";
    const neither = "neither-indexable";
    for (const trackId of [spotifyOnly, appleOnly, neither]) {
      await seedCatalogueTrack(db, {
        artists: ["Destination Matrix"],
        title: trackId,
        trackId,
      });
      await makeEvidenceRich(trackId);
    }
    await db.execute({
      args: [appleOnly, neither],
      sql: `update tracks
               set spotify_url = null
             where track_id in (?, ?)`,
    });
    await db.execute({
      args: [spotifyOnly, neither],
      sql: `update tracks
               set apple_music_url = null
             where track_id in (?, ?)`,
    });

    const submitted = await submittedAfterWalk();
    const expected = [RICH, spotifyOnly, appleOnly];
    const ids = submitted.map((entry) => entry.trackId);
    for (const trackId of expected) {
      expect(ids.filter((id) => id === trackId)).toHaveLength(1);
    }
    expect(ids).not.toContain(neither);
  });
});

describe("the thin uncertified track (shape 3)", () => {
  it("still serves a page — reachable, navigable, and not a 404", async () => {
    const data = await resolveTrackPageData(THIN);

    expect(data.status).toBe("found");
    expect(data.status === "found" && data.track.title).toBe("Ferrite Bloom");
  });

  it("is NOT indexable and is NOT in the sitemap", async () => {
    const row = await readTrackDestination(THIN);
    const submitted = await submittedAfterWalk();

    expect(row.kind === "found" && row.track.indexable).toBe(false);
    expect(submitted.map((entry) => entry.trackId)).not.toContain(THIN);
  });

  it("omits every fact it does not hold rather than rendering a blank", async () => {
    const data = await resolveTrackPageData(THIN);

    expect(data.status === "found" && data.track).toMatchObject({
      album: undefined,
      albumImageUrl: undefined,
      bpm: undefined,
      isrc: undefined,
      key: undefined,
      label: undefined,
      releaseDate: undefined,
    });
  });
});

describe("the track with no listening source (shape 4)", () => {
  it("serves a page that offers no outbound control at all", async () => {
    const data = await resolveTrackPageData(SOURCELESS);

    expect(data.status === "found" && data.track.listen).toStrictEqual([]);
  });

  it("offers no preview control either, since there is no short source to resolve one from", async () => {
    const data = await resolveTrackPageData(SOURCELESS);

    expect(data.status === "found" && data.track.previewable).toBe(false);
  });

  it("is not indexable, so a page with nowhere to send you is never submitted", async () => {
    const row = await readTrackDestination(SOURCELESS);

    expect(row.kind === "found" && row.track.indexable).toBe(false);
  });
});

describe("the track with no media (shape 5, the data half)", () => {
  it("carries no cover URL, so the page has nothing to preload and falls back to the mark", async () => {
    const data = await resolveTrackPageData(SOURCELESS);

    expect(data.status === "found" && data.track.albumImageUrl).toBeUndefined();
  });

  it("becomes previewable the moment an ISRC lands, without a stored preview URL", async () => {
    await db.execute({
      args: [SOURCELESS],
      sql: `update tracks set isrc = 'GBTEST2600009' where track_id = ?`,
    });
    const data = await resolveTrackPageData(SOURCELESS);

    expect(data.status === "found" && data.track.previewable).toBe(true);
  });
});

describe("the operator stamps", () => {
  it("redirects a long stamped duplicate to its principal", async () => {
    await seedCatalogueTrack(db, {
      artists: ["Ashen Relay"],
      title: "Undertow Ledger",
      trackId: DUPLICATE,
    });
    await db.execute({
      args: [RICH, LONG_FORM_MS, DUPLICATE],
      sql: "update tracks set duplicate_of_track_id = ?, duration_ms = ? where track_id = ?",
    });

    expect(await resolveTrackPageData(DUPLICATE)).toStrictEqual({
      status: "redirect",
      trackId: RICH,
    });
  });

  it("sends a stamped duplicate of a FINDING straight to the coordinate, in one hop", async () => {
    await seedCatalogueTrack(db, {
      artists: ["Nova Kestrel"],
      title: "Synthetic Aurora",
      trackId: DUPLICATE,
    });
    await db.execute({
      args: [CERTIFIED, DUPLICATE],
      sql: `update tracks set duplicate_of_track_id = ? where track_id = ?`,
    });

    expect(await resolveTrackPageData(DUPLICATE)).toStrictEqual({
      logId: "701.1.0A",
      status: "redirect",
    });
  });

  it("sends a stamped duplicate to its principal, permanently", async () => {
    await seedCatalogueTrack(db, {
      artists: ["Ashen Relay"],
      title: "Undertow Ledger",
      trackId: DUPLICATE,
    });
    await db.execute({
      args: [RICH, DUPLICATE],
      sql: `update tracks set duplicate_of_track_id = ? where track_id = ?`,
    });

    expect(await resolveTrackPageData(DUPLICATE)).toStrictEqual({
      status: "redirect",
      trackId: RICH,
    });
  });

  it("keeps a stamped duplicate out of the sitemap", async () => {
    await seedCatalogueTrack(db, {
      artists: ["Ashen Relay"],
      title: "Undertow Ledger",
      trackId: DUPLICATE,
    });
    await makeEvidenceRich(DUPLICATE);
    await db.execute({
      args: [RICH, DUPLICATE],
      sql: `update tracks set duplicate_of_track_id = ? where track_id = ?`,
    });
    const submitted = await submittedAfterWalk();

    expect(submitted.map((entry) => entry.trackId)).not.toContain(DUPLICATE);
  });

  it("404s a dismissed row rather than serving it", async () => {
    await db.execute({
      args: [THIN],
      sql: `update tracks set dismissed_at = '2026-05-02T00:00:00.000Z' where track_id = ?`,
    });

    expect(await resolveTrackPageData(THIN)).toStrictEqual({ status: "missing" });
  });

  it("404s an unknown id", async () => {
    expect(await resolveTrackPageData("no-such-track")).toStrictEqual({ status: "missing" });
  });
});

async function credit(trackId: string, artistId: string, position = 0): Promise<void> {
  await db.execute({
    args: [trackId, artistId, position],
    sql: `insert into track_artists (track_id, artist_id, position) values (?, ?, ?)`,
  });
}

async function placeTrack(
  trackId: string,
  fields: { albumId?: string; releaseDate?: string },
): Promise<void> {
  await db.execute({
    args: [fields.albumId ?? null, fields.releaseDate ?? null, trackId],
    sql: `update tracks set album_id = ?, release_date = ? where track_id = ?`,
  });
}

describe("the record and artist bands", () => {
  beforeEach(async () => {
    await seedArtist(db, { id: "artist-ashen", name: "Ashen Relay", slug: "ashen-relay" });
    await seedAlbum(db, { id: "album-other", name: "Low Orbit", slug: "low-orbit" });
    await credit(RICH, "artist-ashen");
    await credit(CERTIFIED, "artist-ashen");

    await seedCatalogueTrack(db, {
      artists: ["Ashen Relay"],
      title: "Salt Choir",
      trackId: "mb_record-sibling",
    });
    await placeTrack("mb_record-sibling", { albumId: "album-signal", releaseDate: "2026-04-02" });
    await credit("mb_record-sibling", "artist-ashen");

    await seedCatalogueTrack(db, {
      artists: ["Ashen Relay"],
      title: "Glass Tide",
      trackId: "mb_artist-other",
    });
    await placeTrack("mb_artist-other", { albumId: "album-other", releaseDate: "2025-01-10" });
    await credit("mb_artist-other", "artist-ashen");

    await seedCatalogueTrack(db, {
      artists: ["Ashen Relay"],
      title: "Undertow Ledger",
      trackId: "mb_unstamped-twin",
    });
    await placeTrack("mb_unstamped-twin", { albumId: "album-other", releaseDate: "2024-06-01" });
    await credit("mb_unstamped-twin", "artist-ashen");

    await seedCatalogueTrack(db, {
      artists: ["Ashen Relay"],
      title: "Next Year",
      trackId: "mb_unreleased",
    });
    await placeTrack("mb_unreleased", { albumId: "album-other", releaseDate: "2099-01-01" });
    await credit("mb_unreleased", "artist-ashen");
  });

  it("lists the other tracks on the record and by the artist, never the page's own recording", async () => {
    const data = await resolveTrackPageData(RICH);

    expect(data.status).toBe("found");

    if (data.status !== "found") {
      return;
    }

    expect(data.recordTracks?.name).toBe("Signal Bloom");
    expect(data.recordTracks?.tracks.map((track) => track.trackId)).toStrictEqual([
      "mb_record-sibling",
    ]);
    expect(data.artistTracks?.name).toBe("Ashen Relay");
    expect(data.artistTracks?.tracks.map((track) => track.trackId)).toStrictEqual([
      "mb_artist-other",
    ]);
  });

  it("leaves a finding on the same record to the related findings band", async () => {
    const data = await resolveTrackPageData(RICH);

    expect(data.status === "found" && data.related.map((finding) => finding.trackId)).toContain(
      CERTIFIED,
    );
    expect(
      data.status === "found" && data.recordTracks?.tracks.map((track) => track.trackId),
    ).not.toContain(CERTIFIED);
  });

  it("drops a sibling the operator dismissed", async () => {
    await db.execute({
      args: ["mb_artist-other"],
      sql: `update tracks set dismissed_at = '2026-05-01T00:00:00.000Z' where track_id = ?`,
    });

    const data = await resolveTrackPageData(RICH);

    expect(data.status === "found" && data.artistTracks).toBeUndefined();
  });

  it("renders neither band for a track with no record and no credited artist", async () => {
    const data = await resolveTrackPageData(THIN);

    expect(data.status === "found" && [data.recordTracks, data.artistTracks]).toStrictEqual([
      undefined,
      undefined,
    ]);
  });

  it("shows each recording once across close in sound and both bands, up to the band limit", () => {
    const row = (trackId: string, title: string) => ({
      artists: ["Ashen Relay"],
      previewable: false,
      spotifyUrl: undefined,
      title,
      trackId,
    });
    const many = Array.from({ length: TRACK_SIBLING_LIMIT + 3 }, (_, index) =>
      row(`mb_many-${index}`, `Tune ${index}`),
    );

    const bands = trackSiblingBands({
      artist: {
        name: "Ashen Relay",
        tracks: [
          row("mb_on-record", "Salt Choir"),
          row("mb_twin-elsewhere", "Glass Tide"),
          ...many,
        ],
      },
      neighbours: [{ artists: ["Ashen Relay"], title: "Close One", trackId: "mb_neighbour" }],
      record: {
        name: "Signal Bloom",
        tracks: [
          row("mb_neighbour", "Close One"),
          row("mb_neighbour-edition", "Close One"),
          row("mb_on-record", "Salt Choir"),
          row("mb_glass", "Glass Tide"),
        ],
      },
      track: { artists: [{ name: "Ashen Relay" }], title: "Undertow Ledger", trackId: RICH },
    });

    expect(bands.recordTracks?.tracks.map((track) => track.trackId)).toStrictEqual([
      "mb_on-record",
      "mb_glass",
    ]);
    expect(bands.artistTracks?.tracks.map((track) => track.trackId)).toStrictEqual(
      many.slice(0, TRACK_SIBLING_LIMIT).map((track) => track.trackId),
    );
  });

  it("keeps the artist's record-less tracks when the page's own track has no record", async () => {
    await seedCatalogueTrack(db, {
      artists: ["Ashen Relay"],
      title: "Loose Signal",
      trackId: "mb_no-record",
    });
    await placeTrack("mb_no-record", { releaseDate: "2025-03-03" });
    await credit("mb_no-record", "artist-ashen");

    const tracks = await listCatalogueTracksByArtist("artist-ashen", {
      excludeAlbumId: undefined,
      limit: 48,
      today: "2026-11-15",
    });

    expect(tracks.map((track) => track.trackId)).toContain("mb_no-record");
  });

  it("reads the artist band by an artist-id seek and a primary-key lookup per credit", async () => {
    const statement = catalogueTracksByArtistStatement("artist-ashen", {
      excludeAlbumId: "album-signal",
      limit: 48,
      today: "2026-11-15",
    });
    const plan = await db.execute({
      args: statement.args,
      sql: `explain query plan ${statement.sql}`,
    });
    const details = plan.rows.map((row) => (typeof row.detail === "string" ? row.detail : ""));

    expect(details).toContain(
      "SEARCH track_artists USING INDEX track_artists_artist_id_idx (artist_id=?)",
    );
    expect(details.some((detail) => /^SCAN (tracks|track_artists|albums)\b/.test(detail))).toBe(
      false,
    );
    expect(details.filter((detail) => /^SEARCH tracks\b/.test(detail))).toStrictEqual([
      "SEARCH tracks USING INDEX sqlite_autoindex_tracks_1 (track_id=?)",
      "SEARCH tracks USING INDEX sqlite_autoindex_tracks_1 (track_id=?)",
    ]);
  });
});

describe("the track sitemap shards", () => {
  it("places each track in exactly one shard, whatever its ID starts with", async () => {
    const placements: [string, number][] = [
      ["0spotify-id", 1],
      ["mb_0000", 1],
      ["mb_0400", 1],
      ["mb_0fff", 1],
      ["mb_1000", 2],
      ["mb_13ff", 2],
      ["mb_1400", 2],
      ["mb_17ff", 2],
      ["mb_1800", 2],
      ["mb_1bff", 2],
      ["mb_1c00", 2],
      ["mb_1fff", 2],
      ["mb_9fff", 10],
      ["mb_a000", 11],
      ["mb_efff", 15],
      ["mb_f000", 16],
      ["mb_ffff", 16],
      ["zz-late", 16],
    ];

    for (const [trackId] of placements) {
      await seedCatalogueTrack(db, { artists: ["Shard Placement"], title: trackId, trackId });
      await makeEvidenceRich(trackId);
    }
    await observeTrackPages();

    const shards = await Promise.all(
      Array.from({ length: SITEMAP_TRACK_SHARDS }, async (_unused, index) =>
        (await collectSitemapBag("tracks", index + 1)).tracks.map((row) => row.trackId),
      ),
    );

    for (const [trackId, page] of placements) {
      expect(
        shards.flatMap((ids, index) => (ids.includes(trackId) ? [index + 1] : [])),
        trackId,
      ).toStrictEqual([page]);
    }
    expect(shards.flat()).toContain(RICH);
    for (const ids of shards) {
      expect(ids).toStrictEqual([...ids].sort());
    }
  });

  it("submits a track once the daily walk has observed its page", async () => {
    expect(await collectTrackSitemapRows()).toStrictEqual([]);

    await observeTrackPages();

    expect(await collectTrackSitemapRows()).toMatchObject([
      { lastmod: "2026-06-01T00:00:00.000Z", trackId: RICH },
    ]);
  });

  it("reads nothing outside the fixed shards", async () => {
    const execute = vi.spyOn(db, "execute");

    expect((await collectSitemapBag("tracks", 0)).tracks).toStrictEqual([]);
    expect((await collectSitemapBag("tracks", SITEMAP_TRACK_SHARDS + 1)).tracks).toStrictEqual([]);
    expect(execute).not.toHaveBeenCalled();
    execute.mockRestore();
  });

  it("drives every shard part from the observed pages and seeks each track by its key", async () => {
    for (let page = 1; page <= SITEMAP_TRACK_SHARDS; page += 1) {
      const statements = trackSitemapShardStatements(page);

      expect(statements).toHaveLength(4);

      for (const statement of statements) {
        const plan = await db.execute({
          args: statement.args,
          sql: `explain query plan ${statement.sql}`,
        });
        const details = plan.rows
          .map((row) => (typeof row.detail === "string" ? row.detail : ""))
          .join("\n");

        expect(details, details).toMatch(
          /SEARCH version USING INDEX sqlite_autoindex_search_page_versions_1 \(kind=\? AND subject_id>/i,
        );
        expect(details, details).toMatch(
          /SEARCH tracks USING INDEX sqlite_autoindex_tracks_1 \(track_id=\?\)/i,
        );
        expect(details, details).not.toMatch(/SCAN (?:tracks|version)|USE TEMP B-TREE/i);
      }
    }
  });
});

function axisVector(axis: number): number[] {
  return Array.from({ length: EMBEDDING_DIMS }, (_unused, index) => (index === axis ? 1 : 0));
}

describe("close in sound", () => {
  it("renders no band at all when the track carries no embedding", async () => {
    expect(await listSonicNeighbours(RICH)).toStrictEqual([]);
  });

  it("ranks BOTH registers against one another and excludes the target", async () => {
    await seedEmbedding(db, RICH, axisVector(0));
    await seedEmbedding(db, CERTIFIED, axisVector(1));
    await seedEmbedding(db, THIN, axisVector(500));

    const neighbours = await listSonicNeighbours(RICH);

    expect(neighbours.map((neighbour) => neighbour.trackId)).toStrictEqual([CERTIFIED, THIN]);
    expect(neighbours[0]?.logId).toBe("701.1.0A");
    expect(neighbours[1]?.logId).toBeUndefined();
  });

  it("preserves ranked DTOs and the owned-cover preference after winner hydration", async () => {
    const imageKey = "albums/signal-bloom.jpg";
    const imageUpdatedAt = "2026-05-03T12:00:00.000Z";

    await db.execute({
      args: [imageKey, imageUpdatedAt],
      sql: `update albums
               set image_key = ?, image_state = 'resolved', image_updated_at = ?
             where id = 'album-signal'`,
    });
    await seedEmbedding(db, RICH, axisVector(0));
    await seedEmbedding(db, CERTIFIED, axisVector(1));
    await seedEmbedding(db, THIN, axisVector(500));

    expect(await listSonicNeighbours(RICH, 2)).toStrictEqual([
      {
        albumImageUrl: bestAlbumCoverUrl({
          imageKey,
          imageState: "resolved",
          imageUpdatedAt,
          spotifyUrl: "https://i.scdn.co/image/rich-cover",
        }),
        artists: ["Nova Kestrel"],
        bpm: 174,
        durationMs: 270_000,
        key: "F minor",
        logId: "701.1.0A",
        previewable: true,
        releaseDate: "2026-04-02",
        spotifyUrl: `https://open.spotify.com/track/${CERTIFIED}`,
        title: "Synthetic Aurora",
        trackId: CERTIFIED,
      },
      {
        albumImageUrl: undefined,
        artists: ["Quiet Cartel"],
        bpm: undefined,
        durationMs: 270_000,
        key: undefined,
        logId: undefined,
        previewable: false,
        releaseDate: undefined,
        spotifyUrl: `https://open.spotify.com/track/${THIN}`,
        title: "Ferrite Bloom",
        trackId: THIN,
      },
    ]);

    const statement = sonicNeighbourScanStatement(
      new Uint8Array(EMBEDDING_DIMS * Float32Array.BYTES_PER_ELEMENT),
      RICH,
      2,
      undefined,
    );
    const plan = await db.execute({
      args: statement.args,
      sql: `explain query plan ${statement.sql}`,
    });
    expect(
      plan.rows.map((row) => (typeof row.detail === "string" ? row.detail : "")).join("\n"),
    ).toContain("MATERIALIZE winners");
  });

  it("materializes bounded ids before winner-first metadata hydration", async () => {
    const statement = sonicNeighbourScanStatement(
      new Uint8Array(EMBEDDING_DIMS * Float32Array.BYTES_PER_ELEMENT),
      RICH,
      8,
      undefined,
    );
    const plan = await db.execute({
      args: statement.args,
      sql: `explain query plan ${statement.sql}`,
    });
    const details = plan.rows.map((row) => (typeof row.detail === "string" ? row.detail : ""));
    const joined = details.join("\n");

    expect(joined).toContain("MATERIALIZE candidates");
    expect(joined).toContain("MATERIALIZE winners");
    expect(joined).toContain("SCAN winners");
    expect(joined).toMatch(
      /SEARCH tracks USING (?:INDEX )?sqlite_autoindex_tracks_1 \(track_id=\?\)/,
    );
    expect(details.filter((detail) => detail.includes("CORRELATED SCALAR SUBQUERY"))).toHaveLength(
      3,
    );

    const candidatesSql = statement.sql.slice(
      statement.sql.indexOf("with candidates"),
      statement.sql.indexOf("), winners"),
    );
    expect(candidatesSql).not.toContain("embedding_blob");

    const winnersSql = statement.sql.slice(
      statement.sql.indexOf("), winners"),
      statement.sql.indexOf(")\n          select"),
    );
    expect(winnersSql).not.toContain("findings");
    expect(winnersSql).not.toContain("albums");
    expect(winnersSql).not.toContain("album_image");
  });

  it("keeps embedded membership ahead of the actual sonic statement's candidate cap", async () => {
    for (const trackId of [NON_EMBEDDED_EARLY, EMBEDDED_EARLY, EMBEDDED_NEXT]) {
      await seedCatalogueTrack(db, { artists: ["Candidate Fixture"], title: trackId, trackId });
      await makeEvidenceRich(trackId);
    }
    await seedEmbedding(db, EMBEDDED_EARLY, axisVector(0));
    await seedEmbedding(db, EMBEDDED_NEXT, axisVector(1));

    const statement = sonicNeighbourScanStatement(
      new Uint8Array(EMBEDDING_DIMS * Float32Array.BYTES_PER_ELEMENT),
      RICH,
      8,
      undefined,
    );
    const sql = statement.sql.replace(
      vectorFallbackCandidateLimitSql(),
      vectorFallbackCandidateLimitSql(2),
    );
    const result = await db.execute({ args: statement.args, sql });

    expect(result.rows.map((row) => row.track_id)).toStrictEqual([EMBEDDED_EARLY, EMBEDDED_NEXT]);
  });

  it("drops a dismissed or stamped-duplicate neighbour, so every row goes somewhere real", async () => {
    await seedEmbedding(db, RICH, axisVector(0));
    await seedEmbedding(db, CERTIFIED, axisVector(1));
    await seedEmbedding(db, THIN, axisVector(2));
    await db.execute({
      args: [THIN],
      sql: `update tracks set dismissed_at = '2026-05-02T00:00:00.000Z' where track_id = ?`,
    });

    expect((await listSonicNeighbours(RICH)).map((neighbour) => neighbour.trackId)).toStrictEqual([
      CERTIFIED,
    ]);
  });

  it("rides on the resolved page, so a reader can continue from one track to the next", async () => {
    await seedEmbedding(db, RICH, axisVector(0));
    await seedEmbedding(db, SOURCELESS, axisVector(3));
    isSonarTrackEnabled.mockResolvedValue(true);
    searchSonar.mockResolvedValue([{ id: SOURCELESS, score: 0.9 }]);

    const data = await resolveTrackPageData(RICH);

    expect(data.status === "found" && data.neighbours.map((n) => n.trackId)).toStrictEqual([
      SOURCELESS,
    ]);
  });
});

describe("the track page's related findings budget", () => {
  it.each([0, 4, 8])("hydrates four cards after excluding %i sonic neighbours", async (overlap) => {
    const ranked = Array.from(
      { length: 13 },
      (_, index) => `related-${String(13 - index).padStart(2, "0")}`,
    );
    for (const [index, trackId] of ranked.entries()) {
      await seedTrack(db, {
        addedAt: "2026-10-01T00:00:00.000Z",
        logId: `702.1.${index}A`,
        trackId,
      });
    }
    await seedEmbedding(db, RICH, axisVector(0));
    for (const trackId of ranked.slice(0, overlap)) {
      await seedEmbedding(db, trackId, axisVector(1));
    }
    isSonarTrackEnabled.mockResolvedValue(true);
    searchSonar.mockResolvedValue(ranked.slice(0, overlap).map((id) => ({ id, score: 0.9 })));
    const hydrated: string[][] = [];
    const execute = db.execute.bind(db);
    vi.spyOn(db, "execute").mockImplementation(async (statement) => {
      const result = await execute(statement);
      if (result.columns.includes("sonic_seed") && result.columns.includes("log_id")) {
        hydrated.push(
          result.rows.map((row) => (typeof row.track_id === "string" ? row.track_id : "")),
        );
      }
      return result;
    });

    const data = await resolveTrackPageData(RICH);
    expect(data.status).toBe("found");
    if (data.status !== "found") {
      return;
    }
    const shown = new Set(data.neighbours.map((row) => row.trackId));
    const expected = [CERTIFIED, ...ranked]
      .slice(0, 12)
      .filter((id) => !shown.has(id))
      .slice(0, 4);
    expect(data.neighbours).toHaveLength(overlap);
    expect(data.related.map((row) => row.trackId)).toStrictEqual(expected);
    expect(hydrated).toStrictEqual([expected]);
  });
});

describe("the sentinels that are values, not nulls", () => {
  it("keeps the resolved page when its optional neighbour read fails", async () => {
    await expect(
      optionalSonicNeighbours(RICH, async () => {
        throw new Error("optional neighbour outage");
      }),
    ).resolves.toEqual([]);
  });

  it("reports NO length for a row whose duration is the crawler's 0", async () => {
    await db.execute({
      args: [THIN],
      sql: `update tracks set duration_ms = 0 where track_id = ?`,
    });
    const data = await resolveTrackPageData(THIN);

    expect(data.status === "found" && data.track.durationMs).toBeUndefined();
  });

  it("reports NO isrc and NO recording mbid for the empty string", async () => {
    await db.execute({
      args: [THIN],
      sql: `update tracks set isrc = '', mb_recording_id = '   ' where track_id = ?`,
    });
    const data = await resolveTrackPageData(THIN);

    expect(data.status === "found" && data.track.isrc).toBeUndefined();
    expect(data.status === "found" && data.track.mbRecordingId).toBeUndefined();
  });

  it("serves the TRIMMED value, not the padded one the guard tested", async () => {
    await db.execute({
      args: [THIN],
      sql: `update tracks
               set isrc = '  GBTEST2600042  ', key = '  F minor  ',
                   mb_recording_id = '  11111111-2222-3333-4444-555555555555  '
             where track_id = ?`,
    });
    const data = await resolveTrackPageData(THIN);

    expect(data.status === "found" && data.track.isrc).toBe("GBTEST2600042");
    expect(data.status === "found" && data.track.key).toBe("F minor");
    expect(data.status === "found" && data.track.mbRecordingId).toBe(
      "11111111-2222-3333-4444-555555555555",
    );
  });

  it("still reports a real length, isrc and mbid when the archive holds them", async () => {
    await db.execute({
      args: [RICH],
      sql: `update tracks set mb_recording_id = '11111111-2222-3333-4444-555555555555'
             where track_id = ?`,
    });
    const data = await resolveTrackPageData(RICH);

    expect(data.status === "found" && data.track.durationMs).toBe(270_000);
    expect(data.status === "found" && data.track.isrc).toBe("GBTEST2600001");
    expect(data.status === "found" && data.track.mbRecordingId).toBe(
      "11111111-2222-3333-4444-555555555555",
    );
  });
});

describe("the Beatport rail, over a real row", () => {
  it("renders the outbound control but keeps the URL out of the sameAs graph", async () => {
    await db.execute({
      args: [RICH],
      sql: `update tracks set beatport_url = 'https://www.beatport.com/track/undertow/9'
             where track_id = ?`,
    });
    const data = await resolveTrackPageData(RICH);

    expect(data.status).toBe("found");

    if (data.status !== "found") {
      return;
    }

    expect(data.track.listen).toContainEqual({
      href: "https://www.beatport.com/track/undertow/9",
      kind: "beatport",
    });

    const sameAs = sameAsUrls(data.track.listen);

    expect(sameAs).not.toContain("https://www.beatport.com/track/undertow/9");
    expect(sameAs).toContain(`https://open.spotify.com/track/${RICH}`);
  });
});

function nearVector(): number[] {
  return Array.from({ length: EMBEDDING_DIMS }, (_unused, index) =>
    index === 0 ? 1 : index === 3 ? 0.05 : 0,
  );
}

describe("the tempo pre-filter on close in sound", () => {
  it("keeps the selective window on the BPM btree inside the winner scan", async () => {
    const statement = sonicNeighbourScanStatement(
      new Uint8Array(EMBEDDING_DIMS * Float32Array.BYTES_PER_ELEMENT),
      RICH,
      8,
      [160, 188],
    );
    const plan = await db.execute({
      args: statement.args,
      sql: `explain query plan ${statement.sql}`,
    });
    const details = plan.rows
      .map((row) => (typeof row.detail === "string" ? row.detail : ""))
      .join("\n");

    expect(details).toContain("MATERIALIZE winners");
    expect(details).toMatch(/SEARCH tracks USING INDEX tracks_bpm_idx \(bpm>\? AND bpm<\?\)/);
  });

  it("keeps the explicit index requirement on the BPM-window statement at the source", async () => {
    const statement = sonicNeighbourScanStatement(
      new Uint8Array(EMBEDDING_DIMS * Float32Array.BYTES_PER_ELEMENT),
      RICH,
      8,
      [160, 188],
    );
    expect(statement.sql).toContain(" indexed by tracks_bpm_idx");

    const unwindowed = sonicNeighbourScanStatement(
      new Uint8Array(EMBEDDING_DIMS * Float32Array.BYTES_PER_ELEMENT),
      RICH,
      8,
      undefined,
    );
    expect(unwindowed.sql).not.toContain("indexed by");
  });

  it("excludes a NEARER neighbour that sits outside the target's tempo window", async () => {
    await db.execute({
      args: [SOURCELESS],
      sql: `update tracks set bpm = 87 where track_id = ?`,
    });
    await seedEmbedding(db, RICH, axisVector(0));
    await seedEmbedding(db, SOURCELESS, nearVector());
    await seedEmbedding(db, CERTIFIED, axisVector(2));

    expect(
      (await listSonicNeighbours(RICH, 1)).map((neighbour) => neighbour.trackId),
      "the in-window row wins even though the out-of-window one is nearer",
    ).toStrictEqual([CERTIFIED]);
  });

  it("widens to the unfiltered scan rather than returning a short band", async () => {
    await db.execute({
      args: [SOURCELESS],
      sql: `update tracks set bpm = 87 where track_id = ?`,
    });
    await db.execute({
      args: [CERTIFIED],
      sql: `update tracks set bpm = 90 where track_id = ?`,
    });
    await seedEmbedding(db, RICH, axisVector(0));
    await seedEmbedding(db, SOURCELESS, nearVector());
    await seedEmbedding(db, CERTIFIED, axisVector(2));

    expect((await listSonicNeighbours(RICH)).map((neighbour) => neighbour.trackId)).toStrictEqual([
      SOURCELESS,
      CERTIFIED,
    ]);
  });

  it("scans unfiltered when the target has no measured tempo to build a window from", async () => {
    await db.execute({
      args: [RICH],
      sql: `update tracks set bpm = null where track_id = ?`,
    });
    await db.execute({
      args: [SOURCELESS],
      sql: `update tracks set bpm = 87 where track_id = ?`,
    });
    await seedEmbedding(db, RICH, axisVector(0));
    await seedEmbedding(db, SOURCELESS, nearVector());

    expect((await listSonicNeighbours(RICH)).map((neighbour) => neighbour.trackId)).toStrictEqual([
      SOURCELESS,
    ]);
  });
});
