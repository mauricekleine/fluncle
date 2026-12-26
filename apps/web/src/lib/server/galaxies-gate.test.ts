import { type Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIntegrationDb } from "./integration-db";
import { ownedCoverUrl } from "../media";

let db: Client;

vi.mock("./db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db")>();

  return { ...actual, getDb: async () => db };
});

import {
  getGalaxyLensPage,
  getPublicGalaxyBySlug,
  GalaxyNotFoundError,
  countPublicIndexableGalaxies,
  isGalaxyMapFullyNamed,
  listGalaxyPanes,
  listPublicGalaxies,
} from "./galaxies-map";

type SeedGalaxy = {
  centroid?: number[];
  id: string;
  name?: string | null;
  retiredAt?: string | null;
  slug?: string | null;
};

async function seedGalaxy(db: Client, g: SeedGalaxy): Promise<void> {
  await db.execute({
    args: [
      g.id,
      `handle-${g.id}`,
      g.name ?? null,
      g.slug ?? null,
      JSON.stringify(g.centroid ?? [1, 0]),
      g.retiredAt ?? null,
    ],
    sql: `insert into galaxies (id, handle, name, slug, centroid_json, retired_at, split_requested_at, created_at, updated_at)
          values (?, ?, ?, ?, ?, ?, null, 't0', 't0')`,
  });
}

async function seedMembers(db: Client, galaxyId: string, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const id = `${galaxyId}-t${i}`;
    await db.execute({
      args: [id, `cover-${id}`],
      sql: `insert into tracks (track_id, title, artists_json, duration_ms, spotify_url, album_image_url)
            values (?, 'Title', '[]', 1000, '', ?)`,
    });
    await db.execute({
      args: [id, galaxyId, id],
      sql: `insert into findings (track_id, galaxy_id, log_id, added_at) values (?, ?, ?, '2026-07-01')`,
    });
  }
}

describe("the galaxy launch gate", () => {
  beforeEach(async () => {
    db = await createIntegrationDb();
  });

  afterEach(() => db.close());

  it("an EMPTY map is not fully named — every public read is dark", async () => {
    expect(await isGalaxyMapFullyNamed()).toBe(false);
    expect(await countPublicIndexableGalaxies(4)).toBe(0);
    expect(await listPublicGalaxies()).toEqual([]);
    expect(await listGalaxyPanes(4)).toEqual([]);
    expect(await getGalaxyLensPage("anything", 24, 0)).toBeNull();
  });

  it("a PARTIAL map (one named, one unnamed) renders NOTHING public — the load-bearing gate", async () => {
    await seedGalaxy(db, { id: "gA", name: "The Liquid Deep", slug: "the-liquid-deep" });
    await seedGalaxy(db, { id: "gB", name: null, slug: null });
    await seedMembers(db, "gA", 5);

    expect(await isGalaxyMapFullyNamed()).toBe(false);
    expect(await countPublicIndexableGalaxies(4)).toBe(0);

    expect(await listPublicGalaxies()).toEqual([]);
    expect(await listGalaxyPanes(4)).toEqual([]);
    expect(await getGalaxyLensPage("the-liquid-deep", 24, 0)).toBeNull();
    await expect(getPublicGalaxyBySlug("the-liquid-deep", 24, 0)).rejects.toBeInstanceOf(
      GalaxyNotFoundError,
    );
  });

  it("a FULLY named map lights every public read up together", async () => {
    await seedGalaxy(db, {
      centroid: [1, 0],
      id: "gA",
      name: "The Liquid Deep",
      slug: "the-liquid-deep",
    });
    await seedGalaxy(db, {
      centroid: [0.9, 0.1],
      id: "gB",
      name: "Weightless Rollers",
      slug: "weightless-rollers",
    });
    await seedGalaxy(db, {
      centroid: [0, 1],
      id: "gC",
      name: "The Feral Steppers",
      slug: "the-feral-steppers",
    });
    await seedMembers(db, "gA", 6);
    await seedMembers(db, "gB", 3);
    await seedMembers(db, "gC", 1);

    expect(await isGalaxyMapFullyNamed()).toBe(true);

    const listed = await listPublicGalaxies();
    expect(listed.map((g) => g.slug)).toEqual([
      "the-liquid-deep",
      "weightless-rollers",
      "the-feral-steppers",
    ]);
    expect(listed[0]?.memberCount).toBe(6);
    expect(await countPublicIndexableGalaxies(4)).toBe(1);
    expect(await countPublicIndexableGalaxies(6)).toBe(1);

    const execute = vi.spyOn(db, "execute");
    const panes = await listGalaxyPanes(4);
    expect(panes.map((p) => p.slug)).toContain("the-liquid-deep");
    expect(panes.find((p) => p.slug === "the-liquid-deep")?.covers).toEqual([
      "cover-gA-t0",
      "cover-gA-t1",
      "cover-gA-t2",
      "cover-gA-t3",
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    execute.mockRestore();

    const page = await getGalaxyLensPage("the-liquid-deep", 24, 0);
    expect(page?.galaxy.slug).toBe("the-liquid-deep");
    expect(page?.adjacent.map((a) => a.slug)).toEqual(["weightless-rollers", "the-feral-steppers"]);

    await expect(getPublicGalaxyBySlug("the-liquid-deep", 24, 0)).resolves.toMatchObject({
      galaxy: { slug: "the-liquid-deep" },
    });
    await expect(getPublicGalaxyBySlug("no-such-galaxy", 24, 0)).rejects.toBeInstanceOf(
      GalaxyNotFoundError,
    );
  });

  it("ranks logged members before dropping missing covers and keeps empty panes", async () => {
    await seedGalaxy(db, { id: "g", name: "Rollers", slug: "rollers" });
    await seedGalaxy(db, { id: "z", name: "Empty", slug: "empty" });
    await seedMembers(db, "g", 7);
    await db.execute(
      `update galaxies set centroid_json = '[1.0000000596046449,null,"x",false,1]' where id = 'g'`,
    );
    await db.execute("update findings set log_id = null where track_id = 'g-t1'");
    await db.execute(`insert into track_embeddings (track_id, embedding_blob) values
      ('g-t1', vector32('[1,0]')), ('g-t2', vector32('[0,1]')),
      ('g-t4', vector32('[1,0]')), ('g-t5', vector32('[1,0]'))`);
    await db.execute("update tracks set album_image_url = null where track_id = 'g-t5'");
    await db.execute(`insert into albums (id, name, slug, image_key, image_state, image_updated_at, created_at, updated_at)
      values ('a', 'Album', 'album', 'cover.jpg', 'resolved', '2026-01-01', 't0', 't0')`);
    await db.execute("update tracks set album_id = 'a' where track_id = 'g-t4'");

    expect(await listGalaxyPanes(5)).toEqual([
      {
        covers: [
          ownedCoverUrl("cover.jpg", "2026-01-01"),
          "cover-g-t2",
          "cover-g-t0",
          "cover-g-t3",
        ],
        memberCount: 7,
        name: "Rollers",
        slug: "rollers",
      },
      { covers: [], memberCount: 0, name: "Empty", slug: "empty" },
    ]);

    await db.execute("update albums set image_state = 'pending'");
    expect((await listGalaxyPanes(1))[0]?.covers).toEqual(["cover-g-t4"]);

    await db.execute("update tracks set track_id = ' ' where track_id = 'g-t0'");
    await db.execute("update findings set track_id = ' ' where track_id = 'g-t0'");
    expect((await listGalaxyPanes(4))[0]?.covers).toEqual(["cover-g-t4", "cover-g-t2"]);
  });

  it("only requires a matching centroid when ranking a stored vector", async () => {
    await seedGalaxy(db, { id: "g", name: "Rollers", slug: "rollers" });
    await seedMembers(db, "g", 1);
    await db.execute("update galaxies set centroid_json = 'broken'");
    expect((await listGalaxyPanes(5))[0]?.covers).toEqual(["cover-g-t0"]);

    await db.execute(
      `insert into track_embeddings (track_id, embedding_blob) values ('g-t0', vector32('[1,0]'))`,
    );
    expect((await listGalaxyPanes(0))[0]?.covers).toEqual([]);
    await expect(listGalaxyPanes(5)).rejects.toThrow("vectors must have the same length");
  });

  it("a RETIRED unnamed galaxy never blocks the launch (excluded from the gate)", async () => {
    await seedGalaxy(db, { id: "gA", name: "The Liquid Deep", slug: "the-liquid-deep" });
    await seedGalaxy(db, { id: "gDead", name: null, retiredAt: "t9", slug: null });
    await seedGalaxy(db, {
      id: "gNamedDead",
      name: "Former System",
      retiredAt: "t9",
      slug: "former-system",
    });
    await seedMembers(db, "gA", 5);
    await seedMembers(db, "gNamedDead", 8);

    expect(await isGalaxyMapFullyNamed()).toBe(true);
    expect(await countPublicIndexableGalaxies(4)).toBe(1);
    expect((await listPublicGalaxies()).map((g) => g.slug)).toEqual(["the-liquid-deep"]);

    expect((await listGalaxyPanes(5)).map((g) => g.slug)).toEqual(["the-liquid-deep"]);
    expect((await listPublicGalaxies()).some((g) => g.slug === null)).toBe(false);
  });
});
