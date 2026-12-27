import { type Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ db: undefined as Client | undefined }));

vi.mock("./db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db")>();

  return { ...actual, getDb: async () => holder.db };
});

import { createIntegrationDb, seedAlbum, seedMixtape, seedTrack } from "./integration-db";
import { listSyndicationFeedItems } from "./syndication-feed";

let db: Client;

beforeEach(async () => {
  db = await createIntegrationDb();
  holder.db = db;
});

afterEach(() => {
  db.close();
});

describe("listSyndicationFeedItems", () => {
  it("interleaves findings and published mixtapes newest first", async () => {
    await seedTrack(db, {
      addedAt: "2026-07-01T00:00:00.000Z",
      artists: ["Artist A", "Artist B"],
      logId: "001.1.1A",
      title: "Older",
      trackId: "t-older",
    });
    await seedMixtape(db, {
      addedAt: "2026-07-02T00:00:00.000Z",
      id: "mix-1",
      logId: "002.F.1A",
      note: "  An hour in the dark.  ",
      title: "Test Mixtape | 002.F.1A",
    });
    await seedTrack(db, {
      addedAt: "2026-07-03T00:00:00.000Z",
      artists: ["Artist C"],
      logId: "003.1.1A",
      title: "Newer",
      trackId: "t-newer",
    });

    const items = await listSyndicationFeedItems();

    expect(items).toEqual([
      {
        addedAt: "2026-07-03T00:00:00.000Z",
        imageUrl: undefined,
        itemType: "finding",
        link: "https://www.fluncle.com/log/003.1.1A",
        note: undefined,
        spotifyUrl: "https://open.spotify.com/track/t-newer",
        title: "Artist C — Newer",
        trackId: "t-newer",
      },
      {
        addedAt: "2026-07-02T00:00:00.000Z",
        imageUrl: expect.stringContaining("/api/mixtape-cover/002.F.1A?size=square"),
        itemType: "mixtape",
        link: "https://www.fluncle.com/log/002.F.1A",
        note: "An hour in the dark.",
        spotifyUrl: undefined,
        title: "Test Mixtape",
        trackId: "002.F.1A",
      },
      expect.objectContaining({ title: "Artist A, Artist B — Older", trackId: "t-older" }),
    ]);
  });

  it("holds back a mixtape that is still distributing or has no coordinate", async () => {
    await seedMixtape(db, { id: "mix-live", logId: "002.F.1A" });
    await seedMixtape(db, { id: "mix-distributing", logId: "002.F.1B", status: "distributing" });
    await seedMixtape(db, { id: "mix-unminted", logId: null });

    const items = await listSyndicationFeedItems();

    expect(items.map((item) => item.trackId)).toEqual(["002.F.1A"]);
  });

  it("links a finding with no coordinate to Spotify, then to the site when it has neither", async () => {
    await seedTrack(db, {
      addedAt: "2026-07-02T00:00:00.000Z",
      logId: null,
      trackId: "t-spotify",
    });
    await seedTrack(db, {
      addedAt: "2026-07-01T00:00:00.000Z",
      logId: null,
      trackId: "t-bare",
    });
    await db.execute("update tracks set spotify_url = null where track_id = 't-bare'");
    await db.execute("update findings set note = '   ' where track_id = 't-bare'");

    const items = await listSyndicationFeedItems();

    expect(items.map(({ link, note, spotifyUrl }) => ({ link, note, spotifyUrl }))).toEqual([
      {
        link: "https://open.spotify.com/track/t-spotify",
        note: undefined,
        spotifyUrl: "https://open.spotify.com/track/t-spotify",
      },
      { link: "https://www.fluncle.com", note: undefined, spotifyUrl: undefined },
    ]);
  });

  it("serves the owned album cover once it resolves and the Spotify cover until then", async () => {
    await seedAlbum(db, { id: "album-1", slug: "album-1" });
    await seedTrack(db, { logId: "001.1.1A", trackId: "t-1" });
    await db.execute(
      "update tracks set album_id = 'album-1', album_image_url = 'https://example.com/spotify.jpg' where track_id = 't-1'",
    );
    await db.execute(
      "update albums set image_key = 'albums/album-1.jpg', image_state = 'pending' where id = 'album-1'",
    );

    expect((await listSyndicationFeedItems())[0]?.imageUrl).toBe("https://example.com/spotify.jpg");

    await db.execute("update albums set image_state = 'resolved' where id = 'album-1'");

    expect((await listSyndicationFeedItems())[0]?.imageUrl).toContain("/albums/album-1.jpg?v=");
  });

  it("applies the limit across both kinds and breaks an added_at tie by id", async () => {
    const addedAt = "2026-07-01T00:00:00.000Z";
    await seedTrack(db, { addedAt, logId: "001.1.1A", trackId: "a-track" });
    await seedMixtape(db, { addedAt, id: "mix-1", logId: "002.F.1A" });
    await seedTrack(db, { addedAt, logId: "001.1.1B", trackId: "b-track" });

    const items = await listSyndicationFeedItems(2);

    expect(items.map((item) => item.trackId)).toEqual(["b-track", "a-track"]);
  });
});
