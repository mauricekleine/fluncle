import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as api from "../api";
import { distributeYoutube, nextOffset } from "./mixtape-youtube";

test("streams the full video and replays only unconfirmed bytes until YouTube completes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fluncle-youtube-"));
  const path = join(dir, "video.mp4");
  const sessionUri = "https://upload.test/session";
  const admin = spyOn(api, "adminApiPost").mockResolvedValue({
    accessToken: "fixture",
    sessionUri,
  });
  const upload = spyOn(globalThis, "fetch");
  try {
    writeFileSync(path, "0123456789");
    upload
      .mockResolvedValueOnce(new Response(null, { headers: { Range: "bytes=0-2" }, status: 308 }))
      .mockResolvedValueOnce(new Response(null, { status: 308 }))
      .mockResolvedValueOnce(Response.json({ id: "video" }, { status: 201 }));

    await distributeYoutube("mix", path);

    const puts = [];
    for (const [url, init] of upload.mock.calls) {
      expect(url).toBe(sessionUri);
      expect(init?.method).toBe("PUT");
      expect(init?.body).toBeInstanceOf(ReadableStream);
      const headers = new Headers(init?.headers);
      puts.push({
        body: await new Response(init?.body).text(),
        length: headers.get("Content-Length"),
        range: headers.get("Content-Range"),
      });
    }
    expect(puts).toEqual([
      { body: "0123456789", length: "10", range: null },
      { body: "3456789", length: "7", range: "bytes 3-9/10" },
      { body: "3456789", length: "7", range: "bytes 3-9/10" },
    ]);
    expect(admin).toHaveBeenCalledTimes(2);
    expect(admin).toHaveBeenLastCalledWith("/api/v1/admin/mixtapes/mix/youtube/finalize", {
      videoId: "video",
    });
  } finally {
    upload.mockRestore();
    admin.mockRestore();
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("nextOffset", () => {
  test("parses a confirmed range to the next byte offset", () => {
    expect(nextOffset("bytes=0-262143", 0)).toBe(262144);
  });

  test("handles a zero-length confirmed range", () => {
    expect(nextOffset("bytes=0-0", 99)).toBe(1);
  });

  test("falls back when the header is missing", () => {
    expect(nextOffset(null, 512)).toBe(512);
  });

  test("falls back when the header is unparseable", () => {
    expect(nextOffset("garbage", 512)).toBe(512);
  });
});
