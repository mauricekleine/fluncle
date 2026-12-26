import { type Client, type InStatement } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIntegrationDb, seedCatalogueTrack, seedMixtape, seedTrack } from "./integration-db";
import { listMixtapeMembershipsForTracks, setMixtapeMembers } from "./mixtapes";

let db: Client;

vi.mock("./db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db")>();

  return { ...actual, getDb: () => Promise.resolve(db) };
});

beforeEach(async () => {
  db = await createIntegrationDb();
});

afterEach(() => {
  db.close();
});

async function savedMembers() {
  const result = await db.execute(
    `select finding_id, position, start_ms, track_id from mixtape_tracks
     where mixtape_id = 'mix-1' order by position`,
  );

  return result.rows;
}

describe("setMixtapeMembers", () => {
  beforeEach(async () => {
    await seedMixtape(db, { id: "mix-1", logId: null, status: "distributing" });
    await seedTrack(db, { logId: "001.1.1A", trackId: "a" });
    await db.execute(
      "insert into mixtape_tracks (mixtape_id, track_id, finding_id, position) values ('mix-1', 'a', 'a', 1)",
    );
  });

  it("replaces members in order, preferring finding IDs over Log IDs and Log IDs over catalogue IDs", async () => {
    await seedTrack(db, { logId: "a", trackId: "b" });
    await seedTrack(db, { logId: "002.1.1B", trackId: "c" });
    await seedCatalogueTrack(db, { trackId: "002.1.1B" });
    await seedTrack(db, { logId: null, trackId: "d" });

    const batch = vi.spyOn(db, "batch");
    const result = await setMixtapeMembers("mix-1", {
      members: [{ ref: " 002.1.1B ", startMs: 0 }, "d", { ref: "a", startMs: 180_000 }],
    });

    expect(batch).toHaveBeenCalledTimes(1);
    expect(await savedMembers()).toEqual([
      { finding_id: "c", position: 1, start_ms: 0, track_id: "c" },
      { finding_id: "d", position: 2, start_ms: null, track_id: "d" },
      { finding_id: "a", position: 3, start_ms: 180_000, track_id: "a" },
    ]);
    expect(result.members.map(({ startMs, trackId }) => [trackId, startMs])).toEqual([
      ["c", 0],
      ["d", undefined],
      ["a", 180_000],
    ]);
  });

  it("bounds reads for a large set and rejects aliases across batches before replacing it", async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `track-${i}`);
    await db.batch(
      ids.flatMap((id) => [
        {
          args: [id],
          sql: "insert into tracks (track_id, title, artists_json, duration_ms, spotify_url) values (?, 'Test', '[]', 1000, '')",
        },
        { args: [id], sql: "insert into findings (track_id, added_at) values (?, '2026-03-01')" },
      ]),
      "write",
    );

    const execute = vi.spyOn(db, "execute");
    const members = ["001.1.1A", ...ids];
    const result = await setMixtapeMembers("mix-1", { members });
    expect(result.members.map((member) => member.trackId)).toEqual(["a", ...ids]);
    expect(execute.mock.calls.length).toBeLessThanOrEqual(6);
    for (const [statement] of execute.mock.calls as [InStatement][]) {
      if (typeof statement !== "string") {
        expect(Object.keys(statement.args ?? {}).length).toBeLessThanOrEqual(250);
      }
    }

    const batch = vi.spyOn(db, "batch");
    await expect(setMixtapeMembers("mix-1", { members: [...members, "a"] })).rejects.toMatchObject({
      code: "duplicate_member",
    });
    expect(batch).not.toHaveBeenCalled();
  });

  it.each(["distributing", "published"])(
    "refuses a minted %s mixtape before resolving members",
    async (status) => {
      await db.execute({
        args: [status],
        sql: "update mixtapes set status = ?, log_id = '020.F.1A'",
      });
      const batch = vi.spyOn(db, "batch");
      await expect(setMixtapeMembers("mix-1", { members: ["ghost"] })).rejects.toMatchObject({
        code: "published_immutable",
      });
      expect(batch).not.toHaveBeenCalled();
    },
  );

  it.each([
    { code: "invalid_members", members: [] },
    { code: "invalid_input", members: [" ", "ghost"] },
    { code: "invalid_start_ms", members: [{ ref: "ghost", startMs: -1 }] },
    { code: "member_not_found", members: ["ghost", { ref: "a", startMs: 0.5 }] },
    { code: "member_not_found", members: ["a", "catalogue"] },
    { code: "duplicate_member", members: ["a", "a"] },
    { code: "duplicate_member", members: ["a", "001.1.1A", " "] },
  ])("returns the first error $code without writing", async ({ code, members }) => {
    await seedCatalogueTrack(db, { trackId: "catalogue" });
    const batch = vi.spyOn(db, "batch");
    await expect(setMixtapeMembers("mix-1", { members })).rejects.toMatchObject({
      code,
      status: 400,
    });
    expect(batch).not.toHaveBeenCalled();
    expect(await savedMembers()).toEqual([
      { finding_id: "a", position: 1, start_ms: null, track_id: "a" },
    ]);
  });
});

describe("listMixtapeMembershipsForTracks", () => {
  it("returns an empty map without touching the db for no ids", async () => {
    const execute = vi.spyOn(db, "execute");
    const result = await listMixtapeMembershipsForTracks([]);

    expect(result).toEqual({});
    expect(execute).not.toHaveBeenCalled();
  });

  it("keys memberships by trackId, carrying status, logId, and title", async () => {
    await seedMixtape(db, { id: "mix-1", logId: "019.F.1A", sequenceNumber: 1, title: "Tape #1" });
    await seedMixtape(db, {
      id: "mix-2",
      logId: "020.F.1B",
      sequenceNumber: 2,
      status: "distributing",
      title: "",
    });
    await db.execute(`insert into mixtape_tracks (mixtape_id, track_id, position) values
      ('mix-1','a',1), ('mix-2','a',1), ('mix-2','b',2)`);

    const result = await listMixtapeMembershipsForTracks(["a", "b"]);

    expect(result.a).toEqual([
      { logId: "019.F.1A", mixtapeId: "mix-1", status: "published", title: "Tape #1" },
      { logId: "020.F.1B", mixtapeId: "mix-2", status: "distributing", title: "" },
    ]);
    expect(result.b).toEqual([
      { logId: "020.F.1B", mixtapeId: "mix-2", status: "distributing", title: "" },
    ]);
  });
});
