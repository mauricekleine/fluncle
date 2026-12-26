import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as api from "../api";
import { distributeYoutube, nextOffset } from "./mixtape-youtube";

const sessionUri = "https://upload.test/session";

function uploadFixture() {
  const dir = mkdtempSync(join(tmpdir(), "fluncle-youtube-"));
  const path = join(dir, "video.mp4");
  const admin = spyOn(api, "adminApiPost").mockResolvedValue({
    accessToken: "fixture",
    sessionUri,
  });
  const upload = spyOn(globalThis, "fetch");
  writeFileSync(path, "0123456789");
  return { admin, dir, path, upload };
}

describe("distributeYoutube", () => {
  let fixture: ReturnType<typeof uploadFixture>;

  beforeEach(() => {
    fixture = uploadFixture();
  });

  afterEach(() => {
    fixture.upload.mockRestore();
    fixture.admin.mockRestore();
    rmSync(fixture.dir, { force: true, recursive: true });
  });

  test("streams the full video and replays only unconfirmed bytes until YouTube completes", async () => {
    const { admin, path, upload } = fixture;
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
  });

  test("checks the session after a lost PUT and resumes from the confirmed byte", async () => {
    const { admin, path, upload } = fixture;
    upload
      .mockResolvedValueOnce(new Response(null, { headers: { Range: "bytes=0-2" }, status: 308 }))
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce(new Response(null, { headers: { Range: "bytes=0-6" }, status: 308 }))
      .mockResolvedValueOnce(Response.json({ id: "video" }));

    await distributeYoutube("mix", path);

    const requests = upload.mock.calls.map(([, init]) => init);
    expect(requests.map((init) => new Headers(init?.headers).get("Content-Range"))).toEqual([
      null,
      "bytes 3-9/10",
      "bytes */10",
      "bytes 7-9/10",
    ]);
    expect(requests[2]?.body).toBeUndefined();
    expect(new Headers(requests[2]?.headers).get("Content-Length")).toBe("0");
    expect(await new Response(requests[3]?.body).text()).toBe("789");
    expect(admin).toHaveBeenCalledTimes(2);
  });

  test("records the status response ID when the last PUT succeeded before disconnecting", async () => {
    const { admin, path, upload } = fixture;
    admin
      .mockResolvedValueOnce({ accessToken: "fixture", sessionUri })
      .mockResolvedValueOnce({ accessToken: "renewed" });
    upload
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ id: "completed" }, { status: 201 }));

    expect((await distributeYoutube("mix", path)).videoId).toBe("completed");
    expect(upload).toHaveBeenCalledTimes(3);
    const probe = upload.mock.calls[2]?.[1];
    expect(probe?.body).toBeUndefined();
    expect(new Headers(probe?.headers).get("Authorization")).toBe("Bearer renewed");
    expect(admin).toHaveBeenLastCalledWith("/api/v1/admin/mixtapes/mix/youtube/finalize", {
      videoId: "completed",
    });
  });

  test.each([404, 410])(
    "opens a new session after a rejected PUT and a %i probe",
    async (status) => {
      const { admin, path, upload } = fixture;
      admin
        .mockResolvedValueOnce({ accessToken: "fixture", sessionUri })
        .mockResolvedValueOnce({ accessToken: "renewed" })
        .mockResolvedValueOnce({ accessToken: "renewed", sessionUri: sessionUri + "/new" });
      upload
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(new Response(null, { status }))
        .mockResolvedValueOnce(Response.json({ id: "video" }));

      expect((await distributeYoutube("mix", path)).videoId).toBe("video");
      expect(upload.mock.calls[2]?.[0]).toBe(sessionUri + "/new");
      expect(await new Response(upload.mock.calls[2]?.[1]?.body).text()).toBe("0123456789");
      expect(admin).toHaveBeenCalledTimes(4);
    },
  );

  test("preserves the last upload failure when retries run out", async () => {
    const { admin, path, upload } = fixture;
    const failure = new Error("read failed");
    for (let attempt = 0; attempt < 6; attempt++) {
      upload
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(new Response(null, { status: 308 }));
    }
    await expect(distributeYoutube("mix", path)).rejects.toMatchObject({
      cause: failure,
      code: "youtube_upload_failed",
    });
    expect(admin).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(12);
  });

  test.each(["disconnect", "401"])(
    "starts at byte zero when the status after %s has no Range",
    async (cause) => {
      const { path, upload } = fixture;
      upload.mockResolvedValueOnce(
        new Response(null, { headers: { Range: "bytes=0-2" }, status: 308 }),
      );
      if (cause === "401") {
        upload.mockResolvedValueOnce(new Response(null, { status: 401 }));
      } else {
        upload.mockRejectedValueOnce(new Error("connection reset"));
      }
      upload
        .mockResolvedValueOnce(new Response(null, { status: 308 }))
        .mockResolvedValueOnce(Response.json({ id: "video" }));

      await distributeYoutube("mix", path);

      const probe = upload.mock.calls[2]?.[1];
      expect(new Headers(probe?.headers).get("Content-Range")).toBe("bytes */10");
      const replay = upload.mock.calls[3]?.[1];
      expect(new Headers(replay?.headers).get("Content-Range")).toBeNull();
      expect(new Headers(replay?.headers).get("Content-Length")).toBe("10");
      expect(await new Response(replay?.body).text()).toBe("0123456789");
    },
  );

  test.each([
    { code: "youtube_put_failed", response: new Response(null, { status: 410 }) },
    {
      code: "youtube_put_failed",
      response: new Response(null, { headers: { Range: "bytes=0-9" }, status: 308 }),
    },
    {
      code: "youtube_put_failed",
      response: new Response(null, { headers: { Range: "bytes=0-3,5-8" }, status: 308 }),
    },
    { code: "youtube_no_video_id", response: Response.json({}) },
  ])(
    "stops without replay or finalization when status is ambiguous (%#)",
    async ({ code, response }) => {
      const { admin, path, upload } = fixture;
      upload.mockRejectedValueOnce(new Error("connection reset")).mockResolvedValueOnce(response);
      await expect(distributeYoutube("mix", path)).rejects.toMatchObject({ code });
      expect(upload).toHaveBeenCalledTimes(2);
      expect(admin).toHaveBeenCalledTimes(1);
    },
  );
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
