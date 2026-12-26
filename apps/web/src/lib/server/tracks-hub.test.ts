import { type Client, type InStatement } from "@libsql/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ db: undefined as Client | undefined }));

vi.mock("./db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db")>();

  return { ...actual, getDb: async () => holder.db };
});

import { CatalogueHubPageOutOfRangeError } from "./labels";
import { runWithDatabaseRequestScope } from "./database-request-scope";
import { createIntegrationDb } from "./integration-db";
import {
  hubCorpusFingerprint,
  hubPageAnchorsFromRows,
  persistHubPageAnchors,
} from "./hub-page-anchors";
import { parseTracksHubPayload } from "../tracks-search";
import { readKeyHistogram, resetKeyHistogramCache } from "./key-histogram";
import { publicTrackWhere } from "../../db/public-track-visibility";
import { LONG_FORM_MS } from "../catalogue-eligibility";
import {
  type TracksHubEntry,
  TRACKS_HUB_ANCHOR_ADDRESS,
  TRACKS_HUB_PAGE_SIZE,
  countAllTracks,
  listTracksHubPage,
  listTracksHubYearLane,
  resetTracksHubAggregateCache,
  resolveTracksHubEntities,
  tracksHubClauses,
  tracksHubAnchorExtractionQuery,
  tracksHubCountQuery,
  tracksHubHydrateQuery,
  tracksHubIdPageQuery,
  tracksHubSeekIdPageQuery,
  tracksHubYearLaneQuery,
  yearPages,
} from "./tracks-hub";

let db: Client;

async function seedTrack(options: {
  bpm?: number;
  key?: string;
  label?: string;
  labelId?: string;
  releaseDate: null | string;
  trackId: string;
}): Promise<void> {
  await db.execute({
    args: [
      options.trackId,
      `Title ${options.trackId}`,
      JSON.stringify(["Artist"]),
      options.releaseDate,
      `https://open.spotify.com/track/${options.trackId}`,
      options.bpm ?? null,
      options.key ?? null,
      options.label ?? null,
      options.labelId ?? null,
    ],
    sql: `insert into tracks
            (track_id, title, artists_json, release_date, spotify_url, duration_ms, bpm, key, label, label_id)
          values (?, ?, ?, ?, ?, 210000, ?, ?, ?, ?)`,
  });
}

async function certify(options: {
  galaxyId?: string;
  logId: string;
  trackId: string;
}): Promise<void> {
  await db.execute({
    args: [options.trackId, options.logId, options.galaxyId ?? null],
    sql: `insert into findings (track_id, log_id, added_at, galaxy_id)
          values (?, ?, '2020-01-01T00:00:00.000Z', ?)`,
  });

  await db.execute({
    args: [options.trackId],
    sql: `update tracks set is_catalogue = 0 where track_id = ?`,
  });
}

async function seedArtist(id: string, name: string, slug: string): Promise<void> {
  await db.execute({
    args: [id, name, slug, "2020-01-01", "2020-01-01"],
    sql: `insert into artists (id, name, slug, created_at, updated_at) values (?, ?, ?, ?, ?)`,
  });
}

async function linkArtist(trackId: string, artistId: string): Promise<void> {
  await db.execute({
    args: [trackId, artistId],
    sql: `insert into track_artists (track_id, artist_id, position) values (?, ?, 1)`,
  });
}

async function seedLabel(id: string, name: string, slug: string): Promise<void> {
  await db.execute({
    args: [id, name, slug, "2020-01-01", "2020-01-01"],
    sql: `insert into labels (id, name, slug, created_at, updated_at) values (?, ?, ?, ?, ?)`,
  });
}

async function seedGalaxy(options: {
  id: string;
  name: null | string;
  slug: null | string;
}): Promise<void> {
  await db.execute({
    args: [options.id, `handle-${options.id}`, options.name, options.slug],
    sql: `insert into galaxies (id, handle, name, slug, centroid_json, created_at, updated_at)
          values (?, ?, ?, ?, '[]', '2020-01-01', '2020-01-01')`,
  });
}

function ids(entries: TracksHubEntry[]): string[] {
  return entries.map((entry) =>
    entry.kind === "finding" ? entry.finding.trackId : entry.track.trackId,
  );
}

beforeEach(async () => {
  db = await createIntegrationDb();
  holder.db = db;

  resetTracksHubAggregateCache();
});

describe("listTracksHubPage — the register split + the linked row", () => {
  it("excludes long catalogue rows from rows, totals, and year lanes while retaining findings", async () => {
    const now = new Date("2026-10-01T00:00:00Z");
    await seedTrack({ releaseDate: "2024-01-01", trackId: "short" });
    await seedTrack({ releaseDate: "2025-01-01", trackId: "long-catalogue" });
    await seedTrack({ releaseDate: "2026-01-01", trackId: "long-finding" });
    await db.execute({
      args: [LONG_FORM_MS],
      sql: `update tracks set duration_ms = ?
        where track_id in ('long-catalogue', 'long-finding')`,
    });
    await certify({ logId: "L000001", trackId: "long-finding" });

    const page = await listTracksHubPage({}, 1, now);
    expect(ids(page.items)).toEqual(["long-finding", "short"]);
    expect(page.total).toBe(2);
    expect(await countAllTracks(now)).toBe(2);
    expect(await listTracksHubYearLane({}, now)).toEqual([
      { page: 1, year: "2026" },
      { page: 1, year: "2024" },
    ]);
  });

  it("holds future full and partial dates out of rows, counts, and year lanes", async () => {
    const now = new Date("2026-10-01T00:00:00Z");
    await seedTrack({ releaseDate: "2026-10-01", trackId: "today" });
    await seedTrack({ releaseDate: "2026-10", trackId: "month" });
    await seedTrack({ releaseDate: "2026", trackId: "year" });
    await seedTrack({ releaseDate: null, trackId: "undated" });
    await seedTrack({ releaseDate: "2026-10-02", trackId: "tomorrow" });
    await seedTrack({ releaseDate: "2026-11", trackId: "next-month" });
    await seedTrack({ releaseDate: "2027", trackId: "next-year" });

    const page = await listTracksHubPage({}, 1, now);
    expect(ids(page.items)).toEqual(["today", "month", "year", "undated"]);
    expect(page.total).toBe(4);
    expect(await countAllTracks(now)).toBe(4);
    expect(await listTracksHubYearLane({}, now)).toEqual([{ page: 1, year: "2026" }]);
  });

  it("returns findings lit (a coordinate) and catalogue rows unlit (no coordinate)", async () => {
    await seedTrack({ releaseDate: "2022-01-01", trackId: "f1" });
    await certify({ logId: "200.7.1A", trackId: "f1" });
    await seedTrack({ releaseDate: "2021-01-01", trackId: "c1" });
    await db.execute({
      args: ["c1"],
      sql: `update tracks set album_image_url = 'https://i.scdn.co/image/cover',
             bpm = 174, key = 'F minor', isrc = 'GBTEST2600001' where track_id = ?`,
    });

    const { items } = await listTracksHubPage({}, 1);

    const finding = items.find((entry) => entry.kind === "finding");
    const catalogue = items.find((entry) => entry.kind === "catalogue");

    expect(finding?.kind === "finding" && finding.finding.logId).toBe("200.7.1A");

    expect(catalogue?.kind === "catalogue" && "logId" in catalogue.track).toBe(false);
    expect(catalogue?.kind === "catalogue" && catalogue.track.trackId).toBe("c1");
    if (catalogue?.kind === "catalogue") {
      expect(catalogue.track).toMatchObject({
        albumImageUrl: expect.any(String),
        bpm: 174,
        durationMs: 210000,
        key: "F minor",
        previewable: true,
      });
    }
  });

  it("resolves an artist credit to its slug when the entity exists, plain otherwise", async () => {
    await seedArtist("art_1", "Artist", "artist-one");
    await seedTrack({ releaseDate: "2022-01-01", trackId: "linked" });
    await linkArtist("linked", "art_1");

    await seedTrack({ releaseDate: "2021-01-01", trackId: "orphan" });

    const { items } = await listTracksHubPage({}, 1);
    const linked = items.find((entry) => ids([entry])[0] === "linked");
    const orphan = items.find((entry) => ids([entry])[0] === "orphan");

    expect(linked?.artistLinks).toEqual([{ name: "Artist", slug: "artist-one" }]);
    expect(orphan?.artistLinks).toEqual([{ name: "Artist" }]);
  });

  it("carries the imprint slug on both registers when the label has a page", async () => {
    await seedLabel("lbl_1", "Hospital Records", "hospital-records");
    await seedTrack({
      label: "Hospital Records",
      labelId: "lbl_1",
      releaseDate: "2022-01-01",
      trackId: "f1",
    });
    await certify({ logId: "200.7.1A", trackId: "f1" });
    await seedTrack({
      label: "Hospital Records",
      labelId: "lbl_1",
      releaseDate: "2021-01-01",
      trackId: "c1",
    });

    const { items } = await listTracksHubPage({}, 1);
    const finding = items.find((entry) => entry.kind === "finding");
    const catalogue = items.find((entry) => entry.kind === "catalogue");

    expect(finding?.kind === "finding" && finding.finding.labelSlug).toBe("hospital-records");
    expect(catalogue?.kind === "catalogue" && catalogue.labelSlug).toBe("hospital-records");
    expect(catalogue?.kind === "catalogue" && catalogue.label).toBe("Hospital Records");
  });
});

describe("tracksHubHydrateQuery — one probe per column", () => {
  it("computes each row's sonic seed once, not once per projection that carries it", () => {
    const { sql } = tracksHubHydrateQuery(["a", "b"]);

    expect(sql.match(/\bas sonic_seed\b/g)).toHaveLength(1);
  });
});

describe("listTracksHubPage — the order", () => {
  it("is newest release first, track_id the tiebreak, undated rows last", async () => {
    await seedTrack({ releaseDate: "2020-05-01", trackId: "old" });
    await seedTrack({ releaseDate: "2023-05-01", trackId: "new" });
    await seedTrack({ releaseDate: "2023-05-01", trackId: "tie" });
    await seedTrack({ releaseDate: null, trackId: "undated" });

    const { items } = await listTracksHubPage({}, 1);

    expect(ids(items)).toEqual(["tie", "new", "old", "undated"]);
  });
});

describe("listTracksHubPage — numbered pagination", () => {
  it("slices into 48-row pages with an honest total + page count", async () => {
    for (let index = 0; index < 50; index += 1) {
      const day = String(index + 1).padStart(2, "0");
      await seedTrack({ releaseDate: `2021-01-${day}`, trackId: `t${day}` });
    }

    const page1 = await listTracksHubPage({}, 1);
    const page2 = await listTracksHubPage({}, 2);

    expect(page1.page).toBe(1);
    expect(page1.total).toBe(50);
    expect(page1.pageCount).toBe(2);
    expect(page1.items).toHaveLength(TRACKS_HUB_PAGE_SIZE);
    expect(page2.items).toHaveLength(2);

    const seen = new Set([...ids(page1.items), ...ids(page2.items)]);
    expect(seen.size).toBe(50);
  });

  it("throws for a page past the end (the route 404s, never clamps)", async () => {
    await seedTrack({ releaseDate: "2022-01-01", trackId: "only" });

    await expect(listTracksHubPage({}, 2)).rejects.toBeInstanceOf(CatalogueHubPageOutOfRangeError);
  });

  it("serves a deep filtered page from memoized anchors and keeps the past-end 404", async () => {
    for (let index = 0; index < 482; index += 1) {
      await seedTrack({
        bpm: 174,
        releaseDate: "2024-01-01",
        trackId: `deep-${String(index).padStart(3, "0")}`,
      });
    }

    const page10 = await listTracksHubPage({ bpmMin: 170 }, 10);
    const page11 = await listTracksHubPage({ bpmMin: 170 }, 11);
    const adjacent = [...ids(page10.items), ...ids(page11.items)];

    expect(page10.items).toHaveLength(48);
    expect(page11.items).toHaveLength(2);
    expect(new Set(adjacent).size).toBe(adjacent.length);
    await expect(listTracksHubPage({ bpmMin: 170 }, 12)).rejects.toBeInstanceOf(
      CatalogueHubPageOutOfRangeError,
    );
  });

  it("grows a shared prefix of year-filtered anchors and seeks across tied dates", async () => {
    await db.execute(`with recursive seq(i) as (
        select 1 union all select i + 1 from seq where i < 2017
      )
      insert into tracks (track_id, title, artists_json, release_date, duration_ms)
      select printf('%04d', i), 'Track', '["Artist"]', '2024', 210000 from seq`);
    const filter = { yearMax: 2025 };
    const extractionSizes: number[] = [];
    const execute = db.execute.bind(db);
    vi.spyOn(db, "execute").mockImplementation(async (statement: InStatement) => {
      const result = await execute(statement);
      if (typeof statement !== "string" && statement.sql.includes("row_number() over")) {
        extractionSizes.push(result.rows.length);
      }
      return result;
    });

    for (const page of [11, 12, 16, 17, 43, 11]) {
      const offset = (page - 1) * TRACKS_HUB_PAGE_SIZE;
      const expected = await execute(tracksHubIdPageQuery(filter, TRACKS_HUB_PAGE_SIZE, offset));
      const result = await listTracksHubPage(filter, page);
      expect(ids(result.items)).toEqual(expected.rows.map((row) => row.track_id));
      expect(result.total).toBe(2017);
    }
    await expect(listTracksHubPage(filter, 44)).rejects.toBeInstanceOf(
      CatalogueHubPageOutOfRangeError,
    );
    expect(extractionSizes).toEqual([15, 31, 42]);
    await listTracksHubPage({ ...filter, certified: false }, 11);
    expect(extractionSizes).toEqual([15, 31, 42, 42]);
  });

  it("seeks from a minimum-year boundary in release order without sorting", async () => {
    const { sql, args } = tracksHubSeekIdPageQuery({ yearMin: 2020 }, 11, [
      { id: "0480", key: "2024-01", page: 11 },
    ]);
    const { rows } = await db.execute({ args, sql: `explain query plan ${sql}` });
    const plan = rows.map((row) => row.detail);
    expect(plan).toContainEqual(expect.stringContaining("tracks_release_date_track_id_idx"));
    expect(plan).not.toContainEqual(expect.stringContaining("TEMP B-TREE"));
  });

  it("keeps the larger anchor set when an earlier year lookup fails late", async () => {
    const filter = { yearMin: 2020 };
    const started = Promise.withResolvers<void>();
    const slow = Promise.withResolvers<never>();
    const execute = db.execute.bind(db);
    let extractions = 0;
    vi.spyOn(db, "execute").mockImplementation((statement: InStatement) => {
      if (typeof statement !== "string" && statement.sql.includes("row_number() over")) {
        extractions += 1;
        if (extractions === 1) {
          started.resolve();
          return slow.promise;
        }
      }
      return execute(statement);
    });

    const first = listTracksHubPage(filter, 11);
    await started.promise;
    await expect(listTracksHubPage(filter, 17)).rejects.toBeInstanceOf(
      CatalogueHubPageOutOfRangeError,
    );
    slow.reject(new Error("lost connection"));
    await expect(first).rejects.toThrow("lost connection");
    await expect(listTracksHubPage(filter, 11)).rejects.toBeInstanceOf(
      CatalogueHubPageOutOfRangeError,
    );
    expect(extractions).toBe(2);
  });

  it("serves the deep unfiltered crawler path from its persisted boundary set", async () => {
    for (let index = 0; index < 482; index += 1) {
      await seedTrack({
        releaseDate: "2024-01-01",
        trackId: `persisted-${String(index).padStart(3, "0")}`,
      });
    }

    const extraction = await db.execute(tracksHubAnchorExtractionQuery({}));
    const anchors = hubPageAnchorsFromRows(
      extraction.rows as unknown as Record<string, unknown>[],
      "rd",
      TRACKS_HUB_PAGE_SIZE,
    );
    const first = await db.execute(tracksHubIdPageQuery({}, 1, 0));
    const firstId = (first.rows as unknown as { track_id: string }[])[0]?.track_id;

    await persistHubPageAnchors(
      TRACKS_HUB_ANCHOR_ADDRESS.hub,
      TRACKS_HUB_ANCHOR_ADDRESS.clauseHash,
      anchors,
      hubCorpusFingerprint(482, firstId),
    );

    const page11 = await listTracksHubPage({}, 11);

    expect(page11.items).toHaveLength(2);
    expect(page11.total).toBe(482);
  });

  it.each([
    { futureCount: 5, retainedHeadCount: 0, tailAnchors: true },
    { futureCount: 53, retainedHeadCount: 0, tailAnchors: true },
    { futureCount: 53, retainedHeadCount: 7, tailAnchors: true },
    { futureCount: 53, retainedHeadCount: 500, tailAnchors: true },
    { futureCount: 53, retainedHeadCount: 0, tailAnchors: false },
  ])(
    "keeps deep release-day pages aligned with offsets for $futureCount future rows, $retainedHeadCount retained head rows, and tail anchors $tailAnchors",
    async ({ futureCount, retainedHeadCount, tailAnchors }) => {
      const now = new Date("2026-10-05T12:00:00.000Z");
      const visibleCount = 581;
      for (let index = 0; index < visibleCount; index += 1) {
        await seedTrack({
          releaseDate: index < retainedHeadCount ? "undated-z" : index < 550 ? "2024-01-01" : null,
          trackId: `released-${String(index).padStart(3, "0")}`,
        });
      }
      for (let index = 0; index < futureCount; index += 1) {
        await seedTrack({
          releaseDate: "2027-01-01",
          trackId: `future-${String(index).padStart(3, "0")}`,
        });
      }
      const extraction = await db.execute(tracksHubAnchorExtractionQuery({}));
      const anchors = hubPageAnchorsFromRows(
        extraction.rows as unknown as Record<string, unknown>[],
        "rd",
        TRACKS_HUB_PAGE_SIZE,
      );
      const first = await db.execute(tracksHubIdPageQuery({}, 1, 0));
      const firstId = (first.rows as unknown as { track_id: string }[])[0]?.track_id;
      await persistHubPageAnchors(
        TRACKS_HUB_ANCHOR_ADDRESS.hub,
        TRACKS_HUB_ANCHOR_ADDRESS.clauseHash,
        tailAnchors ? anchors : anchors.filter((anchor) => anchor.page === 2),
        hubCorpusFingerprint(visibleCount + futureCount, firstId),
      );
      const expectedPages = await Promise.all(
        [11, 12, 13].map((page) =>
          db.execute(
            tracksHubIdPageQuery({}, TRACKS_HUB_PAGE_SIZE, (page - 1) * 48, {}, "2026-10-05"),
          ),
        ),
      );
      const statements: string[] = [];
      holder.db = {
        ...db,
        execute: async (statement: InStatement) => {
          statements.push(typeof statement === "string" ? statement : statement.sql);
          return db.execute(statement);
        },
      } as Client;
      const actualPages = [];
      for (const page of [11, 12, 13]) {
        actualPages.push(await listTracksHubPage({}, page, now));
      }
      for (const [index, actual] of actualPages.entries()) {
        const expected = expectedPages[index];
        expect(ids(actual.items)).toEqual(expected?.rows.map((row) => row["track_id"]));
        expect(actual.total).toBe(visibleCount);
        expect(actual.pageCount).toBe(13);
      }
      const adjacent = actualPages.flatMap((page) => ids(page.items));
      expect(new Set(adjacent).size).toBe(adjacent.length);
      expect(statements.some((sql) => sql.includes("row_number() over"))).toBe(
        retainedHeadCount > 480,
      );
      expect(statements.some((sql) => sql.includes("insert into hub_page_anchors"))).toBe(false);
      await expect(listTracksHubPage({}, 14, now)).rejects.toBeInstanceOf(
        CatalogueHubPageOutOfRangeError,
      );
    },
  );

  it("page 1 of an empty result is a legitimate empty page, never a throw", async () => {
    const page = await listTracksHubPage({ bpmMin: 500 }, 1);

    expect(page.items).toEqual([]);
    expect(page.total).toBe(0);
    expect(page.pageCount).toBe(1);
  });
});

describe("listTracksHubPage — the filters compose with the page", () => {
  it("filters by BPM range", async () => {
    await seedTrack({ bpm: 174, releaseDate: "2022-01-01", trackId: "dnb" });
    await seedTrack({ bpm: 128, releaseDate: "2022-01-01", trackId: "house" });

    const { items, total } = await listTracksHubPage({ bpmMax: 180, bpmMin: 170 }, 1);

    expect(ids(items)).toEqual(["dnb"]);
    expect(total).toBe(1);
  });

  it("filters by key, folding enharmonic spellings", async () => {
    await seedTrack({ key: "A# minor", releaseDate: "2022-01-01", trackId: "sharp" });
    await seedTrack({ key: "C major", releaseDate: "2022-01-01", trackId: "other" });

    const { items } = await listTracksHubPage({ key: "Bb minor" }, 1);

    expect(ids(items)).toEqual(["sharp"]);
  });

  it("filters by release year range", async () => {
    await seedTrack({ releaseDate: "2015-06-01", trackId: "y2015" });
    await seedTrack({ releaseDate: "2024-06-01", trackId: "y2024" });

    const { items } = await listTracksHubPage({ yearMax: 2026, yearMin: 2020 }, 1);

    expect(ids(items)).toEqual(["y2024"]);
  });

  it("filters by label (the raw string, case-insensitively) when no entity holds the name", async () => {
    await seedTrack({ label: "Hospital Records", releaseDate: "2022-01-01", trackId: "hosp" });
    await seedTrack({ label: "Shogun Audio", releaseDate: "2022-01-01", trackId: "shogun" });

    const { items } = await listTracksHubPage({ label: "hospital records" }, 1);

    expect(ids(items)).toEqual(["hosp"]);
  });

  it("filters by the label's indexed pointer once the imprint has an entity", async () => {
    await seedLabel("lbl_hosp", "Hospital Records", "hospital-records");
    await db.execute(`update labels set renderable_track_count = 1 where id = 'lbl_hosp'`);
    await seedTrack({
      label: "Hospital Records",
      labelId: "lbl_hosp",
      releaseDate: "2022-01-01",
      trackId: "hosp",
    });
    await seedTrack({ label: "Shogun Audio", releaseDate: "2022-01-01", trackId: "shogun" });

    const resolved = await resolveTracksHubEntities({ label: "Hospital Records" });
    const { items, total } = await listTracksHubPage({ label: "Hospital Records" }, 1);

    expect(resolved).toEqual({ labelId: "lbl_hosp" });
    expect(tracksHubClauses({ label: "Hospital Records" }, resolved)[1]?.sql).toBe(
      "tracks.label_id = ?",
    );
    expect(ids(items)).toEqual(["hosp"]);

    expect(total).toBe(1);
  });

  it("filters by certification (the API tri-state), reading the maintained is_catalogue flag", async () => {
    await seedTrack({ releaseDate: "2022-01-01", trackId: "finding" });
    await certify({ logId: "200.7.1A", trackId: "finding" });
    await seedTrack({ releaseDate: "2021-01-01", trackId: "catalogue_row" });

    const certified = await listTracksHubPage({ certified: true }, 1);
    expect(ids(certified.items)).toEqual(["finding"]);
    expect(certified.total).toBe(1);

    const uncertified = await listTracksHubPage({ certified: false }, 1);
    expect(ids(uncertified.items)).toEqual(["catalogue_row"]);
    expect(uncertified.total).toBe(1);

    const both = await listTracksHubPage({}, 1);
    expect(ids(both.items)).toEqual(["finding", "catalogue_row"]);
    expect(both.total).toBe(2);
  });

  it("filters by galaxy, narrowing the list to certified findings only", async () => {
    await seedGalaxy({ id: "gal_named", name: "Green Sector", slug: "green-sector" });
    await seedTrack({ releaseDate: "2022-01-01", trackId: "in_galaxy" });
    await certify({ galaxyId: "gal_named", logId: "200.7.1A", trackId: "in_galaxy" });
    await seedTrack({ releaseDate: "2022-06-01", trackId: "catalogue_row" });

    const { items } = await listTracksHubPage({ galaxy: "green-sector" }, 1);

    expect(ids(items)).toEqual(["in_galaxy"]);
    expect(items.every((entry) => entry.kind === "finding")).toBe(true);
  });

  it("an unnamed galaxy resolves to nothing (the launch-gate guard in the clause)", async () => {
    await seedGalaxy({ id: "gal_unnamed", name: null, slug: null });
    await seedTrack({ releaseDate: "2022-01-01", trackId: "assigned" });
    await certify({ galaxyId: "gal_unnamed", logId: "200.7.1A", trackId: "assigned" });

    const { items } = await listTracksHubPage({ galaxy: "whatever" }, 1);

    expect(items).toEqual([]);
  });
});

describe("the /tracks serverFn boundary never compiles beyond the hub vocabulary", () => {
  it("a crafted payload's artist/album/text produce NO clauses; the hub axes still compile", () => {
    const payload = {
      filters: { album: "Ancestors EP", artist: "netsky", bpmMin: 170, text: "hospital" },
      page: 1,
    } as unknown as Parameters<typeof parseTracksHubPayload>[0];

    const clauses = tracksHubClauses(parseTracksHubPayload(payload).filters);

    expect(clauses.map((clause) => clause.sql)).toEqual([
      publicTrackWhere("tracks"),
      "tracks.bpm >= ?",
    ]);
  });

  it("a crafted certified flag is stripped, so no is_catalogue clause compiles here", () => {
    const payload = { filters: { certified: true }, page: 1 } as unknown as Parameters<
      typeof parseTracksHubPayload
    >[0];

    expect(tracksHubClauses(parseTracksHubPayload(payload).filters)).toEqual([
      { args: [], sql: publicTrackWhere("tracks") },
    ]);
  });
});

describe("the year fast lane", () => {
  it("maps each present year to the page it starts on, newest first, undated excluded", async () => {
    await seedTrack({ releaseDate: "2024-05-01", trackId: "a" });
    await seedTrack({ releaseDate: "2024-01-01", trackId: "b" });
    await seedTrack({ releaseDate: "2022-01-01", trackId: "c" });
    await seedTrack({ releaseDate: null, trackId: "undated" });

    const lane = await listTracksHubYearLane({});

    expect(lane).toEqual([
      { page: 1, year: "2024" },
      { page: 1, year: "2022" },
    ]);
  });

  it("composes with an active non-year filter", async () => {
    await seedTrack({ bpm: 174, releaseDate: "2023-01-01", trackId: "dnb" });
    await seedTrack({ bpm: 128, releaseDate: "2024-01-01", trackId: "house" });

    const lane = await listTracksHubYearLane({ bpmMin: 170 });

    expect(lane).toEqual([{ page: 1, year: "2023" }]);
  });

  it("yearPages folds counts to pages by the page size (pure)", () => {
    expect(
      yearPages(
        [
          { n: 50, year: "2024" },
          { n: 10, year: "2023" },
          { n: 5, year: "2022" },
        ],
        48,
      ),
    ).toEqual([
      { page: 1, year: "2024" },
      { page: 2, year: "2023" },
      { page: 2, year: "2022" },
    ]);
  });

  it("yearPages drops a bucket that is not a four-digit year but still counts its rows", () => {
    expect(
      yearPages(
        [
          { n: 50, year: "2024" },
          { n: 10, year: "" },
          { n: 5, year: "199" },
          { n: 5, year: "2022" },
        ],
        48,
      ),
    ).toEqual([
      { page: 1, year: "2024" },
      { page: 2, year: "2022" },
    ]);
  });
});

describe("countAllTracks", () => {
  it("counts every held track, findings + catalogue", async () => {
    await seedTrack({ releaseDate: "2022-01-01", trackId: "f1" });
    await certify({ logId: "200.7.1A", trackId: "f1" });
    await seedTrack({ releaseDate: "2021-01-01", trackId: "c1" });
    await seedTrack({ releaseDate: null, trackId: "c2" });

    expect(await countAllTracks()).toBe(3);
  });

  it("uses independently ready projected totals, year/key buckets, and default anchors", async () => {
    await seedTrack({ key: "A minor", releaseDate: "2024-01-01", trackId: "a" });
    await seedTrack({ key: "A minor", releaseDate: "20x?long", trackId: "b" });
    await seedTrack({ key: "C major", releaseDate: "", trackId: "c" });
    const { rebuildDefaultTrackHubAnchors, rebuildPublicProjection } =
      await import("./public-projections");
    await rebuildPublicProjection(db, "public_aggregates", {
      generation: "cutover-aggregate",
      limit: 2,
    });
    await rebuildDefaultTrackHubAnchors(db, { generation: "cutover-aggregate" });

    const statements: string[] = [];
    const projectedOnly = {
      ...db,
      execute: async (statement: InStatement) => {
        const sql = typeof statement === "string" ? statement : statement.sql;
        statements.push(sql);
        if (
          sql.includes("select count(*) as total\n          from tracks") ||
          sql.includes("group by year") ||
          sql.includes("group by key")
        ) {
          throw new Error("legacy growing aggregate reached");
        }
        return db.execute(statement);
      },
    } as Client;
    holder.db = projectedOnly;
    resetTracksHubAggregateCache();
    resetKeyHistogramCache();

    expect(await countAllTracks()).toBe(3);
    expect(await listTracksHubYearLane({})).toEqual([{ page: 1, year: "2024" }]);
    expect(await readKeyHistogram()).toEqual([
      { count: 2, key: "A minor" },
      { count: 1, key: "C major" },
    ]);
    expect(ids((await listTracksHubPage({}, 1)).items)).toEqual(["b", "a", "c"]);
    expect(statements.some((sql) => sql.includes("insert into hub_page_anchors"))).toBe(false);

    holder.db = db;
    resetTracksHubAggregateCache();

    expect((await listTracksHubPage({ bpmMin: 1 }, 1)).total).toBe(0);
  });

  it("keeps projected totals, page starts, and year buckets with future releases", async () => {
    const now = new Date("2026-10-01T12:00:00.000Z");
    for (let index = 0; index < 110; index += 1) {
      await seedTrack({
        releaseDate: "2026-09-01",
        trackId: `released-${String(index).padStart(3, "0")}`,
      });
    }
    await seedTrack({ releaseDate: "2026-11-01", trackId: "future-month" });
    await seedTrack({ releaseDate: "2027", trackId: "future-year" });
    await seedTrack({ releaseDate: "20x?long", trackId: "malformed-retained" });
    const { rebuildDefaultTrackHubAnchors, rebuildPublicProjection } =
      await import("./public-projections");
    await rebuildPublicProjection(db, "public_aggregates", {
      generation: "future-aggregate",
      limit: 50,
    });
    await rebuildDefaultTrackHubAnchors(db, { generation: "future-aggregate" });

    const projectedOnly = {
      ...db,
      execute: async (statement: InStatement) => {
        const sql = typeof statement === "string" ? statement : statement.sql;
        if (
          sql.includes("row_number() over") ||
          sql.includes("group by year") ||
          sql.includes("select count(*) as total\n          from tracks")
        ) {
          throw new Error("growing legacy hub shape reached");
        }
        return db.execute(statement);
      },
    } as Client;
    holder.db = projectedOnly;
    resetTracksHubAggregateCache();

    expect(await countAllTracks(now)).toBe(111);
    expect((await listTracksHubPage({}, 1, now)).total).toBe(111);
    expect(ids((await listTracksHubPage({}, 1, now)).items)[0]).toBe("malformed-retained");
    expect(ids((await listTracksHubPage({}, 3, now)).items)).toEqual(
      Array.from({ length: 15 }, (_, index) => `released-${String(14 - index).padStart(3, "0")}`),
    );
    expect(await listTracksHubYearLane({}, now)).toEqual([{ page: 1, year: "2026" }]);
    const releaseDay = new Date("2026-11-01T00:00:01.000Z");
    expect(ids((await listTracksHubPage({}, 1, releaseDay)).items).slice(0, 2)).toEqual([
      "malformed-retained",
      "future-month",
    ]);
    expect(await countAllTracks(releaseDay)).toBe(112);
  });
});

describe("the findings join is paid only when a predicate reads it", () => {
  it("drops the join from the id page, the count, and the year lane under tracks-only filters", () => {
    for (const filters of [
      {},
      { bpmMin: 170 },
      { key: "F minor" },
      { label: "Hospital Records" },
      { certified: true },
      { certified: false },
    ]) {
      expect(tracksHubIdPageQuery(filters, 48, 0).sql).not.toContain("left join findings");
      expect(tracksHubCountQuery(filters).sql).not.toContain("left join findings");
      expect(tracksHubYearLaneQuery(filters).sql).not.toContain("left join findings");
    }
  });

  it("keeps the join for a galaxy filter, whose predicate reads findings.galaxy_id", () => {
    expect(tracksHubIdPageQuery({ galaxy: "green-sector" }, 48, 0).sql).toContain(
      "left join findings",
    );
    expect(tracksHubCountQuery({ galaxy: "green-sector" }).sql).toContain("left join findings");
    expect(tracksHubYearLaneQuery({ galaxy: "green-sector" }).sql).toContain("left join findings");
  });

  it("counts the same page total with the join dropped as the join would have produced", async () => {
    await seedTrack({ releaseDate: "2022-01-01", trackId: "f1" });
    await certify({ logId: "200.7.1A", trackId: "f1" });
    await seedTrack({ releaseDate: "2021-01-01", trackId: "c1" });

    const { items, total } = await listTracksHubPage({}, 1);

    expect(total).toBe(2);
    expect(ids(items)).toEqual(["f1", "c1"]);
  });
});

describe("the page-independent aggregates are memoised", () => {
  it("serves one total and one year lane across a walk down the pager", async () => {
    await seedTrack({ releaseDate: "2024-01-01", trackId: "a" });
    await seedTrack({ releaseDate: "2023-01-01", trackId: "b" });

    const first = await listTracksHubPage({}, 1);

    await seedTrack({ releaseDate: "2022-01-01", trackId: "c" });

    const second = await listTracksHubPage({}, 1);

    expect(first.total).toBe(2);
    expect(second.total).toBe(2);
    expect(ids(second.items)).toEqual(["a", "b", "c"]);

    expect((await listTracksHubPage({ yearMin: 2022 }, 1)).total).toBe(3);
  });

  it("keeps the out-of-range 404 reading the id slice, never the memoised total", async () => {
    await seedTrack({ releaseDate: "2024-01-01", trackId: "a" });

    await expect(listTracksHubPage({}, 2)).rejects.toBeInstanceOf(CatalogueHubPageOutOfRangeError);
  });

  it("reads the unreleased head once per request and fresh on the next one", async () => {
    await seedTrack({ releaseDate: "2024-01-01", trackId: "a" });
    await seedTrack({ releaseDate: "2999-01-01", trackId: "future" });
    const headReads: string[] = [];
    const execute = db.execute.bind(db);
    vi.spyOn(db, "execute").mockImplementation((statement: InStatement) => {
      const sql = typeof statement === "string" ? statement : statement.sql;
      if (sql.includes("as after_today")) {
        headReads.push(sql);
      }
      return execute(statement);
    });
    const now = new Date("2026-10-17T00:00:00.000Z");

    const [page, lane, total] = await runWithDatabaseRequestScope(() =>
      Promise.all([
        listTracksHubPage({ label: "Hospital" }, 1, now),
        listTracksHubYearLane({ label: "Hospital" }, now),
        countAllTracks(now),
      ]),
    );

    expect(headReads).toHaveLength(1);
    expect(page.total).toBe(0);
    expect(lane).toEqual([]);
    expect(total).toBe(1);

    await seedTrack({ releaseDate: "2998-01-01", trackId: "future-b" });
    resetTracksHubAggregateCache();
    const next = await runWithDatabaseRequestScope(() => listTracksHubPage({}, 1, now));

    expect(headReads).toHaveLength(2);
    expect(ids(next.items)).toEqual(["a"]);
  });

  it("evicts a failed load instead of serving the rejection for the rest of the window", async () => {
    await seedTrack({ releaseDate: "2024-01-01", trackId: "a" });
    await db.execute(`alter table tracks rename to tracks_away`);

    await expect(countAllTracks()).rejects.toBeTruthy();

    await db.execute(`alter table tracks_away rename to tracks`);

    expect(await countAllTracks()).toBe(1);
  });
});
