import { type Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ownedCoverUrl } from "@/lib/media";
import {
  getRequestScopedDatabaseClient,
  runWithDatabaseRequestScope,
} from "@/lib/server/database-request-scope";
import { createIntegrationDb, seedAlbum, seedTrack } from "@/lib/server/integration-db";
import { fetchImageDataUri } from "@/lib/server/satori-render";
import { serverHandlers } from "./og.set";

vi.mock("workers-og", () => ({ ImageResponse: Response }));
vi.mock("@/lib/server/satori-render", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/satori-render")>()),
  fetchImageDataUri: vi.fn(async (url: string) => url),
}));

let db: Client;
const trackId = (n: number) => String(n).padStart(22, "0");
const logId = (n: number) => String(n).padStart(3, "0") + ".1.1A";
const raw = (n: number) => `https://example.com/${n}.jpg`;
const updatedAt = "2026-03-01T00:00:00Z";

beforeAll(async () => {
  db = await createIntegrationDb();
  await seedAlbum(db, { id: "owned", slug: "owned" });
  await db.execute({
    args: [updatedAt],
    sql: "update albums set image_state = 'resolved', image_key = 'albums/owned.jpg', image_updated_at = ? where id = 'owned'",
  });
  for (let n = 1; n <= 7; n++) {
    await seedTrack(db, { logId: logId(n), trackId: trackId(n) });
    await db.execute({
      args: [n === 2 ? null : raw(n), n === 4 ? "owned" : null, trackId(n)],
      sql: "update tracks set album_image_url = ?, album_id = ? where track_id = ?",
    });
  }
});

afterAll(() => db.close());

function card(tokens: string[]) {
  return runWithDatabaseRequestScope(async () => {
    await getRequestScopedDatabaseClient("primary", async () => db);
    const request = new Request(
      `https://www.fluncle.com/api/og/set?set=${encodeURIComponent(tokens.join(","))}`,
    );
    const response = await serverHandlers.GET({ request });
    return response.text();
  });
}

describe("the set share card", () => {
  it("counts all matched Log IDs and gives only the first five slots in request order", async () => {
    const execute = vi.spyOn(db, "execute");
    const html = await card([
      "invalid",
      logId(99),
      trackId(1),
      " " + logId(4),
      logId(4),
      ...[2, 7, 3, 6, 5].map(logId),
    ]);

    expect(html).toContain("6 bangers, mixed clean");
    expect(Array.from(html.matchAll(/<img src="([^"]+)"/g), (match) => match[1])).toEqual([
      ownedCoverUrl("albums/owned.jpg", updatedAt, "medium"),
      raw(7),
      raw(3),
      raw(6),
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    const result = await execute.mock.results[0]?.value;
    expect(result?.rows).toHaveLength(5);
    expect(result?.columns).toHaveLength(5);
  });

  it("counts a finding with no cover and ignores a track ID even when it exists", async () => {
    expect(await card([trackId(1), logId(2)])).toContain("1 banger, mixed clean");
    expect(fetchImageDataUri).not.toHaveBeenCalled();
  });

  it("skips the database for an empty set", async () => {
    const execute = vi.spyOn(db, "execute");
    expect(await card(["invalid"])).toContain("Chain a set");
    expect(execute).not.toHaveBeenCalled();
  });

  it("applies the token limit before discarding missing findings", async () => {
    const missing = Array.from({ length: 32 }, (_, i) => logId(i + 10));
    expect(await card([...missing, logId(1)])).toContain("Chain a set");
    expect(fetchImageDataUri).not.toHaveBeenCalled();
  });

  it("propagates a failed read instead of rendering an empty set", async () => {
    vi.spyOn(db, "execute").mockRejectedValueOnce(new Error("read failed"));
    await expect(card([logId(1)])).rejects.toThrow("read failed");
    expect(fetchImageDataUri).not.toHaveBeenCalled();
  });
});
