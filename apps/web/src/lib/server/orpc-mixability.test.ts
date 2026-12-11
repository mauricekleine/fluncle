import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_TOKEN,
  OPERATOR_TOKEN,
  readJson,
  setAdminTokenEnv,
  warmOrpcRouter,
} from "./orpc-test-kit";

const getMixableTracks = vi.fn();
const getMixableOrder = vi.fn();
const getMixTracksByTokens = vi.fn();
const getMixOpeners = vi.fn();
const listMixableArtists = vi.fn();

vi.mock("./tracks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tracks")>();

  return {
    ...actual,
    getMixOpeners: (...args: unknown[]) => getMixOpeners(...args),
    getMixTracksByTokens: (...args: unknown[]) => getMixTracksByTokens(...args),
    getMixableOrder: (...args: unknown[]) => getMixableOrder(...args),
    getMixableTracks: (...args: unknown[]) => getMixableTracks(...args),
    listMixableArtists: (...args: unknown[]) => listMixableArtists(...args),
  };
});

const CERTIFIED_ITEM = {
  artists: ["Calibre"],
  certified: true,
  durationMs: 300000,
  key: "A minor",
  logId: "004.7.2I",
  spotifyUrl: "https://open.spotify.com/track/x",
  title: "Mr Right On",
  trackId: "track-123",
};

beforeAll(setAdminTokenEnv);

warmOrpcRouter();

beforeEach(() => {
  getMixableTracks.mockReset();
  getMixableOrder.mockReset();
  getMixTracksByTokens.mockReset();
  getMixOpeners.mockReset();
  listMixableArtists.mockReset();
});

function get(url: string, token?: string): Request {
  const headers: Record<string, string> = {};

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  return new Request(url, { headers, method: "GET" });
}

describe("oRPC list_mixable_tracks (GET /tracks/{idOrLogId}/mixable)", () => {
  it("returns the ranked candidates with their reason chip, no auth needed", async () => {
    getMixableTracks.mockResolvedValueOnce([
      { ...CERTIFIED_ITEM, reason: { kind: "key", relationship: "same_key" } },
    ]);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      get("https://www.fluncle.com/api/v1/tracks/004.7.2I/mixable"),
    );

    expect(response?.status).toBe(200);
    const body = (await readJson(response)) as {
      findings: { certified: boolean; logId?: string; reason: unknown }[];
      ok: boolean;
    };
    expect(body.ok).toBe(true);
    expect(body.findings[0]?.reason).toEqual({ kind: "key", relationship: "same_key" });
    expect(body.findings[0]?.certified).toBe(true);
    expect(body.findings[0]?.logId).toBe("004.7.2I");
  });

  it("passes the exclude through, ignores the taste seed, and clamps the limit in-handler", async () => {
    getMixableTracks.mockResolvedValueOnce([]);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      get(
        "https://www.fluncle.com/api/v1/tracks/004.7.2I/mixable?exclude=004.7.2I,011.1.6E&taste=calibre,lsb&limit=999",
      ),
    );

    expect(response?.status).toBe(200);
    expect(getMixableTracks).toHaveBeenCalledWith("004.7.2I", {
      exclude: ["004.7.2I", "011.1.6E"],
      limit: 32,
    });
  });

  it("keeps an uncertified candidate free of a Log ID (the unlit register)", async () => {
    getMixableTracks.mockResolvedValueOnce([
      {
        artists: ["Unknown Artist"],
        certified: false,
        durationMs: 240000,
        reason: { kind: "sonic", relationship: "close_in_sound" },
        spotifyUrl: "https://open.spotify.com/track/y",
        title: "Uncertified Roller",
        trackId: "track-999",
      },
    ]);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      get("https://www.fluncle.com/api/v1/tracks/004.7.2I/mixable"),
    );
    const body = (await readJson(response)) as {
      findings: (Record<string, unknown> & { certified: boolean })[];
    };

    expect(body.findings[0]?.certified).toBe(false);
    expect(body.findings[0]).not.toHaveProperty("logId");
    expect(body.findings[0]?.reason).toEqual({ kind: "sonic", relationship: "close_in_sound" });
  });
});

describe("oRPC get_mixable_order (GET /admin/tracks/mixable-order)", () => {
  const ORDER = {
    algorithm: "held-karp" as const,
    order: [
      { artists: ["A"], bpm: 174, flagged: false, key: "A minor", logId: "004.7.2I", title: "One" },
      {
        artists: ["B"],
        bpm: 174,
        flagged: false,
        key: "E minor",
        logId: "011.1.6E",
        title: "Two",
        transitionReason: { kind: "key" as const, relationship: "adjacent" as const },
        transitionScore: 0.85,
      },
    ],
    totalCost: 0.15,
  };

  const URL_BASE = "https://www.fluncle.com/api/v1/admin/tracks/mixable-order";

  it("401s without an admin token", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get(`${URL_BASE}?ids=004.7.2I,011.1.6E`));

    expect(response?.status).toBe(401);
    expect(getMixableOrder).not.toHaveBeenCalled();
  });

  it("resolves the STATIC route (not /tracks/{trackId}) and orders for the agent", async () => {
    getMixableOrder.mockResolvedValueOnce(ORDER);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get(`${URL_BASE}?ids=004.7.2I,011.1.6E`, AGENT_TOKEN));

    expect(response?.status).toBe(200);
    expect(getMixableOrder).toHaveBeenCalledWith(["004.7.2I", "011.1.6E"], {
      seedLogId: undefined,
    });
    const body = (await readJson(response)) as { algorithm: string; ok: boolean };
    expect(body).toMatchObject({ algorithm: "held-karp", ok: true });
  });

  it("passes the seed through", async () => {
    getMixableOrder.mockResolvedValueOnce(ORDER);

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(get(`${URL_BASE}?ids=004.7.2I,011.1.6E&seed=011.1.6E`, OPERATOR_TOKEN));

    expect(getMixableOrder).toHaveBeenCalledWith(["004.7.2I", "011.1.6E"], {
      seedLogId: "011.1.6E",
    });
  });

  it("400s fewer than 2 ids, more than 64, and a non-Log-ID", async () => {
    const { handleOrpc } = await import("./orpc");

    const one = await handleOrpc(get(`${URL_BASE}?ids=004.7.2I`, AGENT_TOKEN));
    expect(one?.status).toBe(400);

    const tooMany = Array.from({ length: 65 }, () => "004.7.2I").join(",");
    const many = await handleOrpc(get(`${URL_BASE}?ids=${tooMany}`, AGENT_TOKEN));
    expect(many?.status).toBe(400);

    const junk = await handleOrpc(get(`${URL_BASE}?ids=004.7.2I,not-a-coord`, AGENT_TOKEN));
    expect(junk?.status).toBe(400);

    expect(getMixableOrder).not.toHaveBeenCalled();
  });

  it("maps an unresolvable Log ID to a clean 400", async () => {
    const { MixableOrderError } = await import("./tracks");
    getMixableOrder.mockRejectedValueOnce(new MixableOrderError("No finding for 999.9.9Z"));

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get(`${URL_BASE}?ids=004.7.2I,999.9.9Z`, AGENT_TOKEN));

    expect(response?.status).toBe(400);
    const body = (await readJson(response)) as { message?: string };
    expect(body.message).toContain("No finding for");
  });
});

describe("oRPC list_set_tracks (GET /mix/set-tracks)", () => {
  const CERTIFIED = {
    artists: ["Netsky"],
    certified: true,
    durationMs: 240000,
    key: "G# minor",
    logId: "004.7.2I",
    spotifyUrl: "https://open.spotify.com/track/a",
    title: "Rio",
    trackId: "track-rio",
  };
  const UNCERTIFIED = {
    artists: ["Unknown Artist"],
    certified: false,
    durationMs: 300000,
    spotifyUrl: "https://open.spotify.com/track/b",
    title: "Catalogue Roller",
    trackId: "4iV5W9uYEdYUVa79Axb7Rh",
  };

  const URL_BASE = "https://www.fluncle.com/api/v1/mix/set-tracks";

  it("resolves a MIXED certified + uncertified chain in order, no auth needed", async () => {
    getMixTracksByTokens.mockResolvedValueOnce([CERTIFIED, UNCERTIFIED]);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get(`${URL_BASE}?set=004.7.2I,4iV5W9uYEdYUVa79Axb7Rh`));

    expect(response?.status).toBe(200);

    expect(getMixTracksByTokens).toHaveBeenCalledWith(["004.7.2I", "4iV5W9uYEdYUVa79Axb7Rh"]);

    const body = (await readJson(response)) as {
      ok: boolean;
      tracks: { certified: boolean; logId?: string; trackId: string }[];
    };
    expect(body.ok).toBe(true);
    expect(body.tracks.map((track) => track.trackId)).toEqual([
      "track-rio",
      "4iV5W9uYEdYUVa79Axb7Rh",
    ]);

    expect(body.tracks[1]?.certified).toBe(false);
    expect(body.tracks[1]).not.toHaveProperty("logId");
  });

  it("drops junk tokens + duplicates quietly before the resolver is called", async () => {
    getMixTracksByTokens.mockResolvedValueOnce([CERTIFIED]);

    const { handleOrpc } = await import("./orpc");

    await handleOrpc(get(`${URL_BASE}?set=004.7.2I,not-a-token,004.7.2I,zzz`));

    expect(getMixTracksByTokens).toHaveBeenCalledWith(["004.7.2I"]);
  });

  it("caps the chain at 32 tokens (MAX_SET_LENGTH), the loader's own guard", async () => {
    getMixTracksByTokens.mockResolvedValueOnce([]);

    const ids = Array.from({ length: 40 }, (_, i) =>
      `t${String(i).padStart(2, "0")}`.padEnd(22, "x"),
    );

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(get(`${URL_BASE}?set=${ids.join(",")}`));

    const passed = getMixTracksByTokens.mock.calls[0]?.[0] as string[];
    expect(passed).toHaveLength(32);
    expect(passed).toEqual(ids.slice(0, 32));
  });

  it("short-circuits an empty / all-junk set to { ok: true, tracks: [] } with no DB read", async () => {
    const { handleOrpc } = await import("./orpc");

    const empty = await handleOrpc(get(`${URL_BASE}?set=`));
    expect(empty?.status).toBe(200);
    expect(await readJson(empty)).toEqual({ ok: true, tracks: [] });

    const junk = await handleOrpc(get(`${URL_BASE}?set=nope,also-not-a-token`));
    expect(await readJson(junk)).toEqual({ ok: true, tracks: [] });

    expect(getMixTracksByTokens).not.toHaveBeenCalled();
  });
});

describe("oRPC list_mixable_artists (GET /mix/artists)", () => {
  const URL_BASE = "https://www.fluncle.com/api/v1/mix/artists";
  const ARTIST = { name: "Netsky", slug: "netsky", trackCount: 12 };

  it("serves the artists with the default limit, no auth needed", async () => {
    listMixableArtists.mockResolvedValueOnce([ARTIST]);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get(URL_BASE));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ artists: [ARTIST], ok: true });
    expect(listMixableArtists).toHaveBeenCalledWith({ limit: 60, q: undefined });
  });

  it("passes the query through and clamps the limit to 200", async () => {
    listMixableArtists.mockResolvedValue([]);

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(get(`${URL_BASE}?q=net&limit=500`));
    await handleOrpc(get(`${URL_BASE}?limit=25`));

    expect(listMixableArtists.mock.calls).toEqual([
      [{ limit: 200, q: "net" }],
      [{ limit: 25, q: undefined }],
    ]);
  });

  it.each(["0", "-3", "lots"])("falls back to the default limit for limit=%s", async (limit) => {
    listMixableArtists.mockResolvedValueOnce([]);

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(get(`${URL_BASE}?limit=${limit}`));

    expect(listMixableArtists).toHaveBeenCalledWith({ limit: 60, q: undefined });
  });

  it("400s a query longer than 200 characters before reading", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get(`${URL_BASE}?q=${"a".repeat(201)}`));

    expect(response?.status).toBe(400);
    expect(listMixableArtists).not.toHaveBeenCalled();
  });
});

describe("oRPC list_mix_openers (GET /mix/openers)", () => {
  const URL_BASE = "https://www.fluncle.com/api/v1/mix/openers";
  const OPENER = {
    artists: ["Netsky"],
    certified: true,
    durationMs: 240000,
    logId: "004.7.2I",
    title: "Rio",
    trackId: "track-rio",
  };

  it("parses the taste seed and serves the openers with the default limit", async () => {
    getMixOpeners.mockResolvedValueOnce([OPENER]);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get(`${URL_BASE}?taste=Netsky,calibre,netsky`));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, tracks: [OPENER] });
    expect(getMixOpeners).toHaveBeenCalledWith(["netsky", "calibre"], { limit: 24 });
  });

  it("clamps the limit to 60 and falls back to 24 for a junk limit", async () => {
    getMixOpeners.mockResolvedValue([]);

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(get(`${URL_BASE}?taste=netsky&limit=999`));
    await handleOrpc(get(`${URL_BASE}?taste=netsky&limit=nope`));

    expect(getMixOpeners.mock.calls).toEqual([
      [["netsky"], { limit: 60 }],
      [["netsky"], { limit: 24 }],
    ]);
  });

  it("400s a request with no taste parameter before reading", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get(URL_BASE));

    expect(response?.status).toBe(400);
    expect(getMixOpeners).not.toHaveBeenCalled();
  });
});
