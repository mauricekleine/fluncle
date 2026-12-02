import { beforeEach, describe, expect, it, vi } from "vitest";
import { radioBoundaryDecision, type RadioScheduleEntry } from "../radio-schedule";
import { SENTRY_RELEASE } from "../sentry-config";
import { get, MIXTAPE, readJson, TRACK, warmOrpcRouter } from "./orpc-test-kit";

const resolveLogPageTarget = vi.fn();
const healthExecute = vi.fn();

vi.mock("./db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./db")>()),
  getDb: async () => ({ execute: healthExecute }),
}));

vi.mock("./log-resolver", () => ({
  resolveLogPageTarget: (...args: unknown[]) => resolveLogPageTarget(...args),
}));

const listTracks = vi.fn();
const getRandomTrack = vi.fn();
const getRandomRadioTrack = vi.fn();
const getRadioEligibleTracks = vi.fn();
const getRadioScheduleAnchor = vi.fn();
const getTrackByIdOrLogId = vi.fn();
let actualGetRadioScheduleAnchor: (
  entries: readonly RadioScheduleEntry[],
  nowMs?: number,
) => Promise<{
  cutoverEpochMs?: number;
  entries?: readonly RadioScheduleEntry[];
  epochMs: number;
  version: string;
}>;

vi.mock("./tracks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tracks")>();
  actualGetRadioScheduleAnchor = actual.getRadioScheduleAnchor;

  return {
    ...actual,
    getRadioEligibleTracks: (...args: unknown[]) => getRadioEligibleTracks(...args),
    getRadioScheduleAnchor: (...args: unknown[]) => getRadioScheduleAnchor(...args),
    getRandomRadioTrack: (...args: unknown[]) => getRandomRadioTrack(...args),
    getRandomTrack: (...args: unknown[]) => getRandomTrack(...args),
    getTrackByIdOrLogId: (...args: unknown[]) => getTrackByIdOrLogId(...args),
    listTracks: (...args: unknown[]) => listTracks(...args),
  };
});

const listTracksHubPage = vi.fn();

vi.mock("./tracks-hub", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tracks-hub")>();

  return {
    ...actual,
    listTracksHubPage: (...args: unknown[]) => listTracksHubPage(...args),
  };
});

const isGalaxyMapFullyNamed = vi.fn();

vi.mock("./galaxies-map", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./galaxies-map")>();

  return {
    ...actual,
    isGalaxyMapFullyNamed: (...args: unknown[]) => isGalaxyMapFullyNamed(...args),
  };
});

warmOrpcRouter();

beforeEach(() => {
  healthExecute.mockReset().mockResolvedValue({ rows: [{ "1": 1 }] });
  resolveLogPageTarget.mockReset();
  listTracks.mockReset();
  listTracksHubPage.mockReset();
  getRandomTrack.mockReset();
  getRandomRadioTrack.mockReset();
  getRadioEligibleTracks.mockReset();
  getRadioScheduleAnchor.mockReset();
  getTrackByIdOrLogId.mockReset();
  isGalaxyMapFullyNamed.mockReset();
  isGalaxyMapFullyNamed.mockResolvedValue(true);
});

describe("oRPC rails — handleOrpc", () => {
  it("ignores non-/api requests (returns null so they fall through)", async () => {
    const { handleOrpc } = await import("./orpc");

    expect(await handleOrpc(get("https://www.fluncle.com/log"))).toBeNull();
    expect(resolveLogPageTarget).not.toHaveBeenCalled();
  });

  it("falls through (null) for an /api route with no contract yet", async () => {
    const { handleOrpc } = await import("./orpc");

    expect(await handleOrpc(get("https://www.fluncle.com/api/v1/me/profile"))).toBeNull();
  });
});

describe("oRPC proof route — GET /tracks/{idOrLogId} (get_track)", () => {
  it("serves a finding as { ok: true, track } on the canonical /api/v1 mount", async () => {
    resolveLogPageTarget.mockResolvedValueOnce({ kind: "track", track: TRACK });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/tracks/abc"));

    expect(response).not.toBeNull();
    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, track: TRACK });
    expect(resolveLogPageTarget).toHaveBeenCalledWith("abc");
  });

  it("serves nothing off the bare /api prefix — it falls through to TanStack", async () => {
    resolveLogPageTarget.mockResolvedValueOnce({ kind: "track", track: TRACK });

    const { handleOrpc } = await import("./orpc");

    expect(await handleOrpc(get("https://www.fluncle.com/api/tracks/abc"))).toBeNull();
    expect(resolveLogPageTarget).not.toHaveBeenCalled();
  });

  it("serves a mixtape arm as { ok: true, mixtape }", async () => {
    resolveLogPageTarget.mockResolvedValueOnce({ kind: "mixtape", mixtape: MIXTAPE });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/tracks/001.F.1A"));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ mixtape: MIXTAPE, ok: true });
  });

  it("404s when nothing resolves — body parity with the legacy jsonError shape", async () => {
    resolveLogPageTarget.mockResolvedValueOnce(undefined);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/tracks/nope"));

    expect(response?.status).toBe(404);

    expect(await readJson(response)).toEqual({
      code: "not_found",
      message: expect.any(String),
      ok: false,
    });
  });

  it("500s an unexpected fault generically — the raw detail never reaches the wire", async () => {
    resolveLogPageTarget.mockRejectedValueOnce(new Error("turso fell over"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/tracks/abc"));

    expect(response?.status).toBe(500);

    const body = await readJson(response);
    expect(body).toEqual({ code: "error", message: "Internal error", ok: false });
    expect(JSON.stringify(body)).not.toContain("turso fell over");
    errSpy.mockRestore();
  });
});

describe("oRPC public read — GET /health (get_health)", () => {
  const expectedSha = SENTRY_RELEASE ?? null;

  it("documents the same flat health envelopes at HTTP 200 and 503", async () => {
    const { generateOpenApiDocument } = await import("./orpc");
    const document = await generateOpenApiDocument();
    const responses = document.paths?.["/health"]?.get?.responses;
    expect(responses?.["200"]).toBeDefined();
    const unavailable = responses?.["503"];
    expect(unavailable).toMatchObject({
      content: {
        "application/json": {
          schema: {
            properties: {
              database: { properties: { status: { const: "down" } } },
              ok: { const: false },
            },
            required: ["database", "ok", "sha"],
          },
        },
      },
    });
  });

  it("serves primary database health and sha with Cache-Control: no-store", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/health"));

    expect(response?.status).toBe(200);
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
    expect(await readJson(response)).toEqual({
      database: { latencyMs: expect.any(Number), queueWaitMs: null, status: "ok" },
      ok: true,
      sha: expectedSha,
    });
  });

  it.each(["error", "timeout"])(
    "returns a public-safe no-store 503 with sha on database %s",
    async (failure) => {
      const { handleOrpc } = await import("./orpc");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.useFakeTimers();
      try {
        if (failure === "error") {
          healthExecute.mockRejectedValue(new Error("private database detail"));
        } else {
          healthExecute.mockImplementation(() => new Promise(() => {}));
        }
        const pending = handleOrpc(get("https://www.fluncle.com/api/v1/health"));
        await vi.advanceTimersByTimeAsync(2500);
        const response = await pending;
        expect(response?.status).toBe(503);
        expect(response?.headers.get("Cache-Control")).toBe("no-store");
        expect(await readJson(response)).toEqual({
          database: {
            latencyMs: failure === "timeout" ? 2500 : 0,
            queueWaitMs: null,
            status: "down",
          },
          ok: false,
          sha: expectedSha,
        });
        expect(warn).toHaveBeenCalledOnce();
        expect(errorLog).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        warn.mockRestore();
        errorLog.mockRestore();
      }
    },
  );
});

describe("oRPC public read — GET /findings (list_findings)", () => {
  const PAGE = {
    nextCursor: "eyJhZGRlZEF0IjoiMjAyNi0wMS0wMSJ9",
    totalCount: 42,
    tracks: [TRACK],
  };

  it("serves the FeedListPage as the body (no ok envelope)", async () => {
    listTracks.mockResolvedValueOnce(PAGE);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/findings"));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual(PAGE);
  });

  it("defaults the limit and includes mixtapes when unwindowed", async () => {
    listTracks.mockResolvedValueOnce(PAGE);

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(get("https://www.fluncle.com/api/v1/findings"));

    expect(listTracks).toHaveBeenCalledWith({
      countTotal: true,
      cursor: undefined,
      includeMixtapes: true,
      lean: true,
      limit: 16,
      since: undefined,
      until: undefined,
    });
  });

  it("clamps the limit to 48 and parses the query params", async () => {
    listTracks.mockResolvedValueOnce(PAGE);

    const { encodeTrackCursor } = await import("./tracks");
    const cursor = encodeTrackCursor({ addedAt: "2026-01-01T00:00:00.000Z", trackId: "abc" });

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(get(`https://www.fluncle.com/api/v1/findings?limit=100&cursor=${cursor}`));

    expect(listTracks).toHaveBeenCalledWith({
      countTotal: false,
      cursor: { addedAt: "2026-01-01T00:00:00.000Z", trackId: "abc" },
      includeMixtapes: true,
      lean: true,
      limit: 48,
      since: undefined,
      until: undefined,
    });
  });

  it("drops mixtapes and normalizes the discovery window when since/until are present", async () => {
    listTracks.mockResolvedValueOnce(PAGE);

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(
      get("https://www.fluncle.com/api/v1/findings?since=2026-01-01&until=2026-02-01T00:00:00Z"),
    );

    expect(listTracks).toHaveBeenCalledWith({
      countTotal: true,
      cursor: undefined,
      includeMixtapes: false,
      lean: true,
      limit: 16,
      since: "2026-01-01T00:00:00.000Z",
      until: "2026-02-01T00:00:00.000Z",
    });
  });

  it("ignores a non-integer limit and a malformed window (degrades like the live route)", async () => {
    listTracks.mockResolvedValueOnce(PAGE);

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(get("https://www.fluncle.com/api/v1/findings?limit=abc&since=not-a-date"));

    expect(listTracks).toHaveBeenCalledWith({
      countTotal: true,
      cursor: undefined,
      includeMixtapes: true,
      lean: true,
      limit: 16,
      since: undefined,
      until: undefined,
    });
  });

  it("skips the archive count on cursor pages, keeps it on page 1 (the redundant-scan fix)", async () => {
    const { encodeTrackCursor } = await import("./tracks");
    const cursor = encodeTrackCursor({ addedAt: "2026-01-01T00:00:00.000Z", trackId: "abc" });
    const { handleOrpc } = await import("./orpc");

    listTracks.mockResolvedValueOnce(PAGE);
    await handleOrpc(get("https://www.fluncle.com/api/v1/findings"));
    expect(listTracks).toHaveBeenLastCalledWith(expect.objectContaining({ countTotal: true }));

    listTracks.mockResolvedValueOnce(PAGE);
    await handleOrpc(get(`https://www.fluncle.com/api/v1/findings?cursor=${cursor}`));
    expect(listTracks).toHaveBeenLastCalledWith(expect.objectContaining({ countTotal: false }));
  });

  it("STRIPS the private sourceAudioKey from a captured finding before it world-serves", async () => {
    const captured = { ...TRACK, sourceAudioKey: "004.7.2I/abc123.m4a", trackId: "captured" };
    listTracks.mockResolvedValueOnce({ totalCount: 1, tracks: [captured] });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/findings"));

    expect(response?.status).toBe(200);
    const body = (await readJson(response)) as { tracks: Array<Record<string, unknown>> };
    expect(body.tracks[0]).not.toHaveProperty("sourceAudioKey");

    expect(body.tracks[0]?.trackId).toBe("captured");
  });
});

describe("oRPC public read — GET /tracks (list_tracks, the reborn enumerator)", () => {
  const FINDING_ENTRY = {
    artistLinks: [],
    finding: { ...TRACK, artistAvatarUrl: undefined, logId: "012.8.0A" },
    kind: "finding" as const,
    releaseDate: "2026-01-01",
  };
  const HUB_PAGE = { items: [FINDING_ENTRY], page: 1, pageCount: 3, total: 120 };

  it("serves the numbered-page envelope with lean, mapped rows", async () => {
    listTracksHubPage.mockResolvedValueOnce(HUB_PAGE);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/tracks"));

    expect(response?.status).toBe(200);
    const body = (await readJson(response)) as {
      ok: true;
      page: number;
      pageCount: number;
      total: number;
      tracks: Array<Record<string, unknown>>;
    };
    expect(body.ok).toBe(true);
    expect(body.page).toBe(1);
    expect(body.pageCount).toBe(3);
    expect(body.total).toBe(120);

    expect(body.tracks[0]?.certified).toBe(true);
    expect(body.tracks[0]?.title).toBe(TRACK.title);
    expect(body.tracks[0]?.logId).toBe("012.8.0A");

    expect(body.tracks[0]?.trackId).toBe(TRACK.trackId);
    expect(body.tracks[0]?.url).toBe("https://www.fluncle.com/log/012.8.0A");
    expect(body.tracks[0]).not.toHaveProperty("note");
    expect(body.tracks[0]).not.toHaveProperty("sourceAudioKey");

    expect(listTracksHubPage).toHaveBeenCalledWith({ certified: undefined }, 1);
  });

  it("gives an uncertified row its trackId + /track destination url, and no coordinate or cover", async () => {
    listTracksHubPage.mockResolvedValueOnce({
      items: [
        {
          artistLinks: [{ name: "Quiet Artist" }],
          kind: "catalogue" as const,
          label: "Quiet Label",
          releaseDate: "2025-05-05",
          track: {
            artistAvatarUrl: undefined,
            artists: ["Quiet Artist"],
            releaseDate: "2025-05-05",
            spotifyUrl: undefined,
            title: "Quiet Tune",
            trackId: "mb_quiet",
          },
        },

        {
          artistLinks: [],
          kind: "catalogue" as const,
          releaseDate: "",
          track: {
            artistAvatarUrl: undefined,
            artists: [],
            releaseDate: "",
            spotifyUrl: undefined,
            title: "Nameless",
            trackId: "mb_nameless",
          },
        },
      ],
      page: 1,
      pageCount: 1,
      total: 2,
    });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/tracks"));

    expect(response?.status).toBe(200);
    const body = (await readJson(response)) as { tracks: Array<Record<string, unknown>> };

    expect(body.tracks[0]).toMatchObject({
      certified: false,
      title: "Quiet Tune",
      trackId: "mb_quiet",
      url: "https://www.fluncle.com/track/mb_quiet",
    });

    expect(body.tracks[0]).not.toHaveProperty("logId");
    expect(body.tracks[0]).not.toHaveProperty("coverImageUrl");
    expect(body.tracks[1]).toMatchObject({ certified: false, trackId: "mb_nameless" });
    expect(body.tracks[1]).not.toHaveProperty("url");
  });

  it("folds the tri-state certified param into the hub filter", async () => {
    listTracksHubPage.mockResolvedValue(HUB_PAGE);

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(get("https://www.fluncle.com/api/v1/tracks?certified=true&page=2"));
    expect(listTracksHubPage).toHaveBeenCalledWith({ certified: true }, 2);

    await handleOrpc(get("https://www.fluncle.com/api/v1/tracks?certified=false"));
    expect(listTracksHubPage).toHaveBeenCalledWith({ certified: false }, 1);
  });

  it("degrades a junk page to 1 (never 400s)", async () => {
    listTracksHubPage.mockResolvedValueOnce(HUB_PAGE);

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(get("https://www.fluncle.com/api/v1/tracks?page=abc"));

    expect(listTracksHubPage).toHaveBeenCalledWith({ certified: undefined }, 1);
  });

  it("404s a page past the end (never clamps to page 1)", async () => {
    const { CatalogueHubPageOutOfRangeError } = await import("./labels");
    listTracksHubPage.mockRejectedValueOnce(new CatalogueHubPageOutOfRangeError());

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/tracks?page=999"));

    expect(response?.status).toBe(404);
    expect(await readJson(response)).toEqual({
      code: "not_found",
      message: expect.any(String),
      ok: false,
    });
  });
});

describe("oRPC public read — GET /stories (list_stories)", () => {
  it("STRIPS the private sourceAudioKey from every story before it world-serves", async () => {
    const captured = { ...TRACK, sourceAudioKey: "004.7.2I/abc123.m4a", trackId: "captured" };
    listTracks.mockResolvedValueOnce({ totalCount: 1, tracks: [captured] });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/stories"));

    expect(response?.status).toBe(200);
    const body = (await readJson(response)) as { tracks: Array<Record<string, unknown>> };
    expect(body.tracks[0]).not.toHaveProperty("sourceAudioKey");
    expect(body.tracks[0]?.trackId).toBe("captured");

    expect(listTracks).toHaveBeenCalledWith({
      cursor: undefined,
      hasVideo: true,
      lean: true,
      limit: 16,
    });
  });
});

describe("oRPC public read — GET /tracks/random (get_random_track)", () => {
  it("serves { ok: true, track }", async () => {
    getRandomTrack.mockResolvedValueOnce(TRACK);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/tracks/random"));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, track: TRACK });
  });

  it("STRIPS the private sourceAudioKey from the served track", async () => {
    getRandomTrack.mockResolvedValueOnce({ ...TRACK, sourceAudioKey: "004.7.2I/abc123.m4a" });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/tracks/random"));

    expect(response?.status).toBe(200);
    const body = (await readJson(response)) as { track: Record<string, unknown> };
    expect(body.track).not.toHaveProperty("sourceAudioKey");
    expect(body.track.trackId).toBe(TRACK.trackId);
  });

  it("404s an empty archive with the custom track_not_found code (byte parity)", async () => {
    getRandomTrack.mockResolvedValueOnce(undefined);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/tracks/random"));

    expect(response?.status).toBe(404);

    expect(await readJson(response)).toEqual({
      code: "track_not_found",
      message: "No tracks found",
      ok: false,
    });
  });
});

describe("oRPC public read — GET /radio/random (get_random_radio_track)", () => {
  it("serves { ok: true, track } from the radio-eligible query", async () => {
    getRandomRadioTrack.mockResolvedValueOnce(TRACK);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/random"));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, track: TRACK });

    expect(getRandomRadioTrack).toHaveBeenCalledTimes(1);
    expect(getRandomTrack).not.toHaveBeenCalled();
  });

  it("STRIPS the private sourceAudioKey from the served track", async () => {
    getRandomRadioTrack.mockResolvedValueOnce({ ...TRACK, sourceAudioKey: "004.7.2I/abc123.m4a" });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/random"));

    expect(response?.status).toBe(200);
    const body = (await readJson(response)) as { track: Record<string, unknown> };
    expect(body.track).not.toHaveProperty("sourceAudioKey");
    expect(body.track.trackId).toBe(TRACK.trackId);
  });

  it("404s an empty eligible set with the custom track_not_found code", async () => {
    getRandomRadioTrack.mockResolvedValueOnce(undefined);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/random"));

    expect(response?.status).toBe(404);
    expect(await readJson(response)).toEqual({
      code: "track_not_found",
      message: "No radio-eligible tracks found",
      ok: false,
    });
  });
});

describe("oRPC public read — GET /radio/now-playing (get_radio_now_playing)", () => {
  const CURRENT = { ...TRACK, logId: "001.1.1A", trackId: "track-a" };
  const NEXT = { ...TRACK, logId: "002.1.1B", trackId: "track-b" };

  function wireSchedule() {
    getRadioEligibleTracks.mockResolvedValueOnce([
      { logId: "001.1.1A", observationDurationMs: 20_000, trackId: "track-a" },
      { logId: "002.1.1B", observationDurationMs: 30_000, trackId: "track-b" },
    ]);

    getRadioScheduleAnchor.mockResolvedValueOnce({
      epochMs: Date.now() - 5_000,
      version: "2:2026-06-10T00:00:00.000Z",
    });
    getTrackByIdOrLogId.mockImplementation(async (id: string) =>
      id === "track-a" ? CURRENT : id === "track-b" ? NEXT : undefined,
    );
  }

  it("serves { ok: true, nowPlaying } — the slot + offset on the shared loop", async () => {
    wireSchedule();

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/now-playing"));

    expect(response?.status).toBe(200);
    const body = (await response?.json()) as {
      ok: true;
      nowPlaying: {
        currentTrack: { trackId: string };
        nextTrack?: { trackId: string };
        offsetMs: number;
        scheduleVersion: string;
        serverEpochMs: number;
        totalLoopDurationMs: number;
        trackCount: number;
      };
    };

    expect(body.ok).toBe(true);
    expect(body.nowPlaying.currentTrack.trackId).toBe("track-a");
    expect(body.nowPlaying.nextTrack?.trackId).toBe("track-b");

    expect(body.nowPlaying.offsetMs).toBeGreaterThanOrEqual(4_000);
    expect(body.nowPlaying.offsetMs).toBeLessThanOrEqual(6_000);
    expect(body.nowPlaying.totalLoopDurationMs).toBe(50_000);
    expect(body.nowPlaying.trackCount).toBe(2);
    expect(body.nowPlaying.scheduleVersion).toBe("2:2026-06-10T00:00:00.000Z");
    expect(typeof body.nowPlaying.serverEpochMs).toBe("number");

    expect(getRandomRadioTrack).not.toHaveBeenCalled();
  });

  it("404s an empty schedule with the custom track_not_found code", async () => {
    getRadioEligibleTracks.mockResolvedValueOnce([]);
    getRadioScheduleAnchor.mockResolvedValueOnce({ epochMs: Date.now(), version: "0:" });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/now-playing"));

    expect(response?.status).toBe(404);
    expect(await response?.json()).toEqual({
      code: "track_not_found",
      message: "No radio-eligible tracks found",
      ok: false,
    });
  });

  it("omits a self-referential nextTrack on a single-finding loop", async () => {
    getRadioEligibleTracks.mockResolvedValueOnce([
      { logId: "001.1.1A", observationDurationMs: 20_000, trackId: "track-a" },
    ]);
    getRadioScheduleAnchor.mockResolvedValueOnce({ epochMs: Date.now(), version: "1:x" });
    getTrackByIdOrLogId.mockResolvedValue(CURRENT);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/now-playing"));

    const body = (await response?.json()) as { nowPlaying: { nextTrack?: unknown } };
    expect(body.nowPlaying.nextTrack).toBeUndefined();
  });

  it("STRIPS the private sourceAudioKey from both hydrated slots", async () => {
    getRadioEligibleTracks.mockResolvedValueOnce([
      { logId: "001.1.1A", observationDurationMs: 20_000, trackId: "track-a" },
      { logId: "002.1.1B", observationDurationMs: 30_000, trackId: "track-b" },
    ]);
    getRadioScheduleAnchor.mockResolvedValueOnce({ epochMs: Date.now() - 5_000, version: "2:s" });

    getTrackByIdOrLogId.mockImplementation(async (id: string) =>
      id === "track-a"
        ? { ...CURRENT, sourceAudioKey: "001.1.1A/aaa.m4a" }
        : id === "track-b"
          ? { ...NEXT, sourceAudioKey: "002.1.1B/bbb.m4a" }
          : undefined,
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/now-playing"));

    const body = (await response?.json()) as {
      nowPlaying: {
        currentTrack: Record<string, unknown>;
        nextTrack?: Record<string, unknown>;
      };
    };
    expect(body.nowPlaying.currentTrack).not.toHaveProperty("sourceAudioKey");
    expect(body.nowPlaying.nextTrack).not.toHaveProperty("sourceAudioKey");
    expect(body.nowPlaying.currentTrack.trackId).toBe("track-a");
  });

  it("strips the galaxy from now-playing until the whole map is named (launch gate)", async () => {
    const PLACED = { ...CURRENT, galaxy: { name: "Nebular", slug: "nebular" } };
    getRadioEligibleTracks.mockResolvedValueOnce([
      { logId: "001.1.1A", observationDurationMs: 20_000, trackId: "track-a" },
    ]);
    getRadioScheduleAnchor.mockResolvedValueOnce({ epochMs: Date.now(), version: "1:g" });
    getTrackByIdOrLogId.mockResolvedValue(PLACED);

    isGalaxyMapFullyNamed.mockReset();
    isGalaxyMapFullyNamed.mockResolvedValue(false);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/now-playing"));

    expect(response?.status).toBe(200);
    const body = (await response?.json()) as {
      nowPlaying: { currentTrack: { galaxy?: unknown; trackId: string } };
    };

    expect(body.nowPlaying.currentTrack.trackId).toBe("track-a");
    expect(body.nowPlaying.currentTrack.galaxy).toBeUndefined();
  });

  it("carries the galaxy on now-playing once the map is fully named", async () => {
    const PLACED = { ...CURRENT, galaxy: { name: "Nebular", slug: "nebular" } };
    getRadioEligibleTracks.mockResolvedValueOnce([
      { logId: "001.1.1A", observationDurationMs: 20_000, trackId: "track-a" },
    ]);
    getRadioScheduleAnchor.mockResolvedValueOnce({ epochMs: Date.now(), version: "1:h" });
    getTrackByIdOrLogId.mockResolvedValue(PLACED);

    isGalaxyMapFullyNamed.mockResolvedValue(true);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/now-playing"));

    const body = (await response?.json()) as {
      nowPlaying: { currentTrack: { galaxy?: { name: string } } };
    };
    expect(body.nowPlaying.currentTrack.galaxy?.name).toBe("Nebular");
  });

  it("re-resolves the slot when hydration crosses a segment boundary so track and offset stay consistent", async () => {
    const epoch = 1_700_000_000_000;
    let now = epoch + 19_990;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);

    try {
      getRadioEligibleTracks.mockResolvedValueOnce([
        { logId: "001.1.1A", observationDurationMs: 20_000, trackId: "track-a" },
        { logId: "002.1.1B", observationDurationMs: 30_000, trackId: "track-b" },
      ]);
      getRadioScheduleAnchor.mockResolvedValueOnce({
        epochMs: epoch,
        version: "2:2026-06-10T00:00:00.000Z",
      });
      getTrackByIdOrLogId.mockImplementation(async (id: string) => {
        now = epoch + 20_050;
        return id === "track-a" ? CURRENT : id === "track-b" ? NEXT : undefined;
      });

      const { handleOrpc } = await import("./orpc");
      const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/now-playing"));

      expect(response?.status).toBe(200);
      const body = (await response?.json()) as {
        nowPlaying: {
          currentTrack: { trackId: string };
          nextTrack?: { trackId: string };
          offsetMs: number;
          serverEpochMs: number;
        };
      };

      expect(body.nowPlaying.currentTrack.trackId).toBe("track-b");
      expect(body.nowPlaying.nextTrack?.trackId).toBe("track-a");
      expect(body.nowPlaying.offsetMs).toBe(50);
      expect(body.nowPlaying.serverEpochMs).toBe(epoch + 20_050);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("resolves and hydrates against the same revision when an active observation is shortened from 50 s to 30 s", async () => {
    const epoch = 1_700_000_000_000;
    let now = epoch;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    let scheduleRow: { epoch_ms: number; version: string } | undefined;

    healthExecute.mockReset();
    healthExecute.mockImplementation(async (query: { args?: unknown[]; sql: string }) => {
      if (query.sql.includes("select epoch_ms, version from radio_schedule")) {
        return { rows: scheduleRow ? [scheduleRow] : [] };
      }
      if (query.sql.includes("insert into radio_schedule")) {
        const [epochMs, , version] = query.args ?? [];
        scheduleRow = { epoch_ms: Number(epochMs), version: String(version) };
        return { rows: [] };
      }
      return { rows: [{ "1": 1 }] };
    });

    getRadioScheduleAnchor.mockImplementation(
      (entries: readonly RadioScheduleEntry[], nowMs?: number) =>
        actualGetRadioScheduleAnchor(entries, nowMs),
    );

    const trackBEntry: RadioScheduleEntry = {
      logId: "002.1.1B",
      observationDurationMs: 50_000,
      observationGeneratedAt: "2026-06-09T00:00:00.000Z",
      trackId: "track-b",
    };
    let trackAEntry: RadioScheduleEntry = {
      logId: "001.1.1A",
      observationDurationMs: 50_000,
      observationGeneratedAt: "2026-06-09T00:00:00.000Z",
      trackId: "track-a",
    };

    getRadioEligibleTracks.mockImplementation(async () => [trackAEntry, trackBEntry]);
    getTrackByIdOrLogId.mockImplementation(async (id: string) =>
      id === "track-a"
        ? {
            ...CURRENT,
            observationDurationMs: trackAEntry.observationDurationMs,
            observationGeneratedAt: trackAEntry.observationGeneratedAt ?? undefined,
          }
        : id === "track-b"
          ? {
              ...NEXT,
              observationDurationMs: trackBEntry.observationDurationMs,
              observationGeneratedAt: trackBEntry.observationGeneratedAt ?? undefined,
            }
          : undefined,
    );

    try {
      const { handleOrpc } = await import("./orpc");

      const firstResponse = await handleOrpc(
        get("https://www.fluncle.com/api/v1/radio/now-playing"),
      );
      expect(firstResponse?.status).toBe(200);

      trackAEntry = {
        ...trackAEntry,
        observationDurationMs: 30_000,
        observationGeneratedAt: "2026-06-10T00:00:00.000Z",
      };

      for (const delta of [45_000, 45_200, 45_400]) {
        now = epoch + delta;
        const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/now-playing"));
        expect(response?.status).toBe(200);
        const body = (await response?.json()) as {
          nowPlaying: {
            currentTrack: { observationDurationMs?: number; trackId: string };
            offsetMs: number;
            serverEpochMs: number;
            totalLoopDurationMs: number;
          };
        };

        const durationMs = body.nowPlaying.currentTrack.observationDurationMs ?? 0;
        expect(body.nowPlaying.currentTrack.trackId).toBe("track-a");
        expect(durationMs).toBe(30_000);
        expect(body.nowPlaying.totalLoopDurationMs).toBe(80_000);
        expect(body.nowPlaying.offsetMs).toBe(delta - 45_000);
        expect(body.nowPlaying.offsetMs).toBeLessThan(durationMs);
        expect(
          radioBoundaryDecision(
            body.nowPlaying.serverEpochMs - body.nowPlaying.offsetMs,
            durationMs,
            body.nowPlaying.serverEpochMs,
          ),
        ).toBe("hold");
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("retries against the fresh revision when an active observation is shortened between schedule read and hydration", async () => {
    const epoch = 1_700_000_000_000;
    const now = epoch + 45_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    let scheduleRow: { epoch_ms: number; version: string } | undefined;

    healthExecute.mockReset();
    healthExecute.mockImplementation(async (query: { args?: unknown[]; sql: string }) => {
      if (query.sql.includes("select epoch_ms, version from radio_schedule")) {
        return { rows: scheduleRow ? [scheduleRow] : [] };
      }
      if (query.sql.includes("insert into radio_schedule")) {
        const [epochMs, , version] = query.args ?? [];
        scheduleRow = { epoch_ms: Number(epochMs), version: String(version) };
        return { rows: [] };
      }
      return { rows: [{ "1": 1 }] };
    });

    getRadioScheduleAnchor.mockImplementation(
      (entries: readonly RadioScheduleEntry[], nowMs?: number) =>
        actualGetRadioScheduleAnchor(entries, nowMs),
    );

    const oldA: RadioScheduleEntry = {
      logId: "001.1.1A",
      observationDurationMs: 50_000,
      observationGeneratedAt: "2026-06-09T00:00:00.000Z",
      trackId: "track-a",
    };
    const newA: RadioScheduleEntry = {
      logId: "001.1.1A",
      observationDurationMs: 30_000,
      observationGeneratedAt: "2026-06-10T00:00:00.000Z",
      trackId: "track-a",
    };
    const trackB: RadioScheduleEntry = {
      logId: "002.1.1B",
      observationDurationMs: 50_000,
      observationGeneratedAt: "2026-06-09T00:00:00.000Z",
      trackId: "track-b",
    };

    await actualGetRadioScheduleAnchor([oldA, trackB], epoch);

    getRadioEligibleTracks
      .mockResolvedValueOnce([oldA, trackB])
      .mockResolvedValueOnce([newA, trackB]);
    getTrackByIdOrLogId.mockImplementation(async (id: string) =>
      id === "track-a"
        ? {
            ...CURRENT,
            observationDurationMs: newA.observationDurationMs,
            observationGeneratedAt: newA.observationGeneratedAt ?? undefined,
          }
        : id === "track-b"
          ? {
              ...NEXT,
              observationDurationMs: trackB.observationDurationMs,
              observationGeneratedAt: trackB.observationGeneratedAt ?? undefined,
            }
          : undefined,
    );

    try {
      const { handleOrpc } = await import("./orpc");
      const response = await handleOrpc(get("https://www.fluncle.com/api/v1/radio/now-playing"));

      expect(response?.status).toBe(200);
      const body = (await response?.json()) as {
        nowPlaying: {
          currentTrack: { observationDurationMs?: number; trackId: string };
          offsetMs: number;
          serverEpochMs: number;
          totalLoopDurationMs: number;
        };
      };

      expect(body.nowPlaying.currentTrack.trackId).toBe("track-a");
      expect(body.nowPlaying.currentTrack.observationDurationMs).toBe(30_000);
      expect(body.nowPlaying.offsetMs).toBe(0);
      expect(body.nowPlaying.totalLoopDurationMs).toBe(80_000);
      expect(
        radioBoundaryDecision(
          body.nowPlaying.serverEpochMs - body.nowPlaying.offsetMs,
          30_000,
          body.nowPlaying.serverEpochMs,
        ),
      ).toBe("hold");
    } finally {
      nowSpy.mockRestore();
    }
  });
});

type ErrorSchema = {
  type?: string;
  additionalProperties?: boolean;
  properties?: Record<string, { type?: string; const?: unknown }>;
  required?: string[];
};

type Operation = {
  deprecated?: boolean;
  operationId?: string;
  responses?: Record<
    string,
    {
      content?: Record<
        string,
        { schema?: { $ref?: string; properties?: Record<string, unknown> } }
      >;
    }
  >;
};

type GeneratedSpec = {
  openapi: string;
  info: { title: string; version: string; summary?: string; description?: string };
  servers?: { url: string }[];
  components?: { schemas?: Record<string, ErrorSchema> };
  paths: Record<string, Record<string, Operation>>;
};

const PUBLIC_OPERATION_IDS = [
  "collectPrivateGalaxyLog",
  "deletePrivateAccount",

  "deletePrivateRecSeed",
  "deletePrivateSavedSet",
  "deletePrivateFollow",
  "deletePrivateWatch",
  "deleteDigestFollow",
  "deregisterDevice",
  "exportPrivateAccountData",

  "getAlbum",

  "getArtist",
  "getCurrentPrivateUser",
  "getEdition",
  "listDigestFollows",

  "getGalaxy",

  "getGraphPreview",
  "getHealth",
  "getLabel",
  "getPrivateAccountExport",
  "getPrivateFrontierEdition",
  "getPrivateFrontierPlaylist",
  "getPrivateGalaxyProgress",
  "getPrivateMutationToken",
  "getPrivatePreferences",
  "getRadioNowPlaying",
  "getRandomRadioTrack",
  "getRandomTrack",
  "getReplicaToken",
  "getTrack",
  "listAlbums",
  "listArtists",
  "listEditions",

  "listFindings",
  "listSimilarTracks",
  "listGalaxies",
  "listLabels",
  "listMixOpeners",
  "listMixableArtists",
  "listMixableTracks",
  "listMixtapes",

  "listPlatformStats",
  "listPrivateFrontierEditions",
  "listPrivateGalaxyCollection",
  "listPrivateRecSeeds",
  "listPrivateRecommendations",
  "listPrivateSavedFindings",
  "listPrivateSavedSets",
  "listPrivateSubmissions",
  "listPrivateFollows",
  "listPrivateWatches",

  "listSimilarArtists",

  "listFresh",
  "listSetTracks",
  "listStories",
  "listTracks",
  "mergePrivateGalaxyProgress",
  "mintPrivateFrontierPlaylist",
  "registerDevice",
  "subscribeFollowDigest",
  "savePrivateFinding",
  "savePrivateRecSeed",
  "savePrivateSet",
  "savePrivateFollow",
  "savePrivateWatch",
  "revokePrivateFollowLinkAccess",
  "searchArchive",
  "searchTracks",
  "submitTrack",
  "subscribeNewsletter",
  "unsavePrivateFinding",
  "updatePrivatePreferences",
  "updatePrivateProfile",
  "updatePrivateSavedSet",
  "unsubscribeFollowDigest",
];

function collectOperationIds(spec: GeneratedSpec): {
  ids: string[];
  paths: string[];
} {
  const ids: string[] = [];
  const paths: string[] = [];

  for (const [path, item] of Object.entries(spec.paths)) {
    for (const operation of Object.values(item)) {
      if (operation.operationId !== undefined) {
        ids.push(operation.operationId);
        paths.push(path);
      }
    }
  }

  return { ids, paths };
}

describe("oRPC OpenAPI generation — the public spec (the flip)", () => {
  it("preserves deprecated watch aliases with legacy response keys", async () => {
    const { generateOpenApiDocument } = await import("./orpc");
    const document = (await generateOpenApiDocument()) as GeneratedSpec;

    expect(document.paths["/me/watches"]?.get).toMatchObject({
      deprecated: true,
      operationId: "listPrivateWatches",
    });
    expect(document.paths["/me/watches"]?.post).toMatchObject({
      deprecated: true,
      operationId: "savePrivateWatch",
    });
    expect(document.paths["/me/watches/{id}"]?.delete).toMatchObject({
      deprecated: true,
      operationId: "deletePrivateWatch",
    });
    expect(
      document.paths["/me/watches"]?.get?.responses?.["200"]?.content?.["application/json"]?.schema
        ?.properties,
    ).toHaveProperty("watches");
    expect(
      document.paths["/me/watches"]?.post?.responses?.["200"]?.content?.["application/json"]?.schema
        ?.properties,
    ).toHaveProperty("watch");
  });
  it("generates a valid OpenAPI 3.1 document with the published info + server", async () => {
    const { generateOpenApiDocument } = await import("./orpc");
    const document = (await generateOpenApiDocument()) as GeneratedSpec;

    expect(document.openapi).toMatch(/^3\.1/);

    expect(document.info.version).toBe("1.0.0");
    expect(document.servers?.[0]?.url).toBe("https://www.fluncle.com/api/v1");

    expect(document.info.title).toContain("Fluncle");
    expect(typeof document.info.summary).toBe("string");
    expect((document.info.summary ?? "").length).toBeGreaterThan(0);
    expect(document.info.description ?? "").toContain("Fluncle");
  });

  it("contains EVERY public op with its correct operationId", async () => {
    const { generateOpenApiDocument } = await import("./orpc");
    const document = (await generateOpenApiDocument()) as GeneratedSpec;
    const { ids } = collectOperationIds(document);

    for (const operationId of PUBLIC_OPERATION_IDS) {
      expect(ids, `public operationId "${operationId}" missing from the generated spec`).toContain(
        operationId,
      );
    }

    expect(document.paths["/tracks/{idOrLogId}"]?.get?.operationId).toBe("getTrack");
  });

  it("contains ZERO admin ops — no path under /admin leaks onto the public spec", async () => {
    const { generateOpenApiDocument } = await import("./orpc");
    const document = (await generateOpenApiDocument()) as GeneratedSpec;
    const { ids, paths } = collectOperationIds(document);

    const adminPaths = paths.filter((path) => path === "/admin" || path.startsWith("/admin/"));
    expect(adminPaths, `admin paths leaked onto the public spec: ${adminPaths.join(", ")}`).toEqual(
      [],
    );

    expect(new Set(ids)).toEqual(new Set(PUBLIC_OPERATION_IDS));
  });

  it("documents the shared Error component as the rails encoder's { code, message, ok: false } envelope", async () => {
    const { generateOpenApiDocument } = await import("./orpc");
    const document = (await generateOpenApiDocument()) as GeneratedSpec;

    const error = document.components?.schemas?.Error;
    expect(error).toBeDefined();
    expect(error?.type).toBe("object");
    expect(error?.additionalProperties).toBe(false);
    expect(new Set(error?.required ?? [])).toEqual(new Set(["code", "message", "ok"]));
    expect(error?.properties?.code?.type).toBe("string");
    expect(error?.properties?.message?.type).toBe("string");
    expect(error?.properties?.ok?.type).toBe("boolean");
    expect(error?.properties?.ok?.const).toBe(false);
  });

  it("attaches the Error envelope as the default response on every public op (sampled)", async () => {
    const { generateOpenApiDocument } = await import("./orpc");
    const document = (await generateOpenApiDocument()) as GeneratedSpec;

    const sampled: [path: string, method: string][] = [
      ["/tracks/{idOrLogId}", "get"],
      ["/tracks", "get"],
      ["/newsletter", "post"],
    ];

    for (const [path, method] of sampled) {
      const operation = document.paths[path]?.[method];
      expect(
        operation,
        `expected ${method.toUpperCase()} ${path} on the public spec`,
      ).toBeDefined();
      const ref = operation?.responses?.default?.content?.["application/json"]?.schema?.$ref;
      expect(ref, `${method.toUpperCase()} ${path} is missing the default Error response`).toBe(
        "#/components/schemas/Error",
      );
    }

    for (const item of Object.values(document.paths)) {
      for (const operation of Object.values(item)) {
        if (operation.operationId === undefined) {
          continue;
        }
        const responses = operation.responses ?? {};
        expect(
          responses.default?.content?.["application/json"]?.schema?.$ref,
          `op "${operation.operationId}" is missing the default Error response`,
        ).toBe("#/components/schemas/Error");

        const nonDefault = Object.keys(responses).filter((status) => status !== "default");
        expect(
          nonDefault.length,
          `op "${operation.operationId}" lost its success response`,
        ).toBeGreaterThan(0);
      }
    }
  });
});
