import { takeWaitUntilPromises } from "../../test/cloudflare-workers-stub";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiUrl, jsonRequest, readJson, warmOrpcRouter } from "./orpc-test-kit";

const requirePublicUser = vi.fn();
const requireAccountMutation = vi.fn();
const getFrontierEdition = vi.fn();
const getFrontierEditions = vi.fn();
const mintOrRefreshFrontierPlaylist = vi.fn();
const uploadFrontierCoverForUser = vi.fn();

vi.mock("./public-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./public-auth")>();

  return {
    ...actual,
    requirePublicUser: (...args: unknown[]) => requirePublicUser(...args),
  };
});

vi.mock("./account-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./account-data")>();

  return {
    ...actual,
    requireAccountMutation: (...args: unknown[]) => requireAccountMutation(...args),
  };
});

vi.mock("./frontier-playlist", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./frontier-playlist")>();

  return {
    ...actual,
    mintOrRefreshFrontierPlaylist: (...args: unknown[]) => mintOrRefreshFrontierPlaylist(...args),
  };
});

vi.mock("./frontier-cover", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./frontier-cover")>();

  return {
    ...actual,
    uploadFrontierCoverForUser: (...args: unknown[]) => uploadFrontierCoverForUser(...args),
  };
});

vi.mock("./frontier-editions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./frontier-editions")>();

  return {
    ...actual,
    getFrontierEdition: (...args: unknown[]) => getFrontierEdition(...args),
    getFrontierEditions: (...args: unknown[]) => getFrontierEditions(...args),
  };
});

const USER = { createdAt: "2026-01-01T00:00:00.000Z", id: "user-1", username: "fan" };

const VERIFIED_USER = { ...USER, crewNumber: 42, emailVerified: true };

const PLAYLIST_URL = "https://open.spotify.com/playlist/frontier-1";

const SUMMARY = { number: 3, refreshedAt: "2026-11-23T06:00:00.000Z", trackCount: 1 };

const TRACK = {
  artists: ["Ashen Relay"],
  slot: "finding" as const,
  title: "Low Orbit",
  trackId: "track-1",
};

function get(path: string): Request {
  return new Request(apiUrl(path), { method: "GET" });
}

function mint(): Request {
  return jsonRequest(apiUrl("/me/frontier-playlist"), "POST", {});
}

warmOrpcRouter();

beforeEach(() => {
  requirePublicUser.mockReset();
  requireAccountMutation.mockReset();
  getFrontierEdition.mockReset();
  getFrontierEditions.mockReset();
  mintOrRefreshFrontierPlaylist.mockReset();
  uploadFrontierCoverForUser.mockReset();
  void takeWaitUntilPromises();
  requirePublicUser.mockResolvedValue(USER);
  requireAccountMutation.mockResolvedValue(VERIFIED_USER);
  uploadFrontierCoverForUser.mockResolvedValue({ uploaded: true });
});

describe("POST /me/frontier-playlist (mint_private_frontier_playlist)", () => {
  it("mints the playlist and queues exactly one cover upload for the new playlist", async () => {
    mintOrRefreshFrontierPlaylist.mockResolvedValue({
      ok: true,
      playlistId: "frontier-1",
      playlistUrl: PLAYLIST_URL,
      status: "minted",
    });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(mint());

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({
      ok: true,
      playlistUrl: PLAYLIST_URL,
      status: "minted",
    });
    expect(mintOrRefreshFrontierPlaylist).toHaveBeenCalledWith(VERIFIED_USER);
    expect(requireAccountMutation.mock.calls[0]?.[1]).toMatchObject({
      action: "account.frontier.mint",
    });

    const queued = takeWaitUntilPromises();

    expect(queued).toHaveLength(1);
    await Promise.all(queued);
    expect(uploadFrontierCoverForUser).toHaveBeenCalledWith({
      crewNumber: 42,
      playlistId: "frontier-1",
      userId: "user-1",
    });
  });

  it("queues no cover upload when the playlist was only refreshed", async () => {
    mintOrRefreshFrontierPlaylist.mockResolvedValue({
      ok: true,
      playlistId: "frontier-1",
      playlistUrl: PLAYLIST_URL,
      status: "refreshed",
    });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(mint());

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({
      ok: true,
      playlistUrl: PLAYLIST_URL,
      status: "refreshed",
    });
    expect(takeWaitUntilPromises()).toEqual([]);
    expect(uploadFrontierCoverForUser).not.toHaveBeenCalled();
  });

  it("403s email_unverified for an unverified account without minting", async () => {
    requireAccountMutation.mockResolvedValue({ ...VERIFIED_USER, emailVerified: false });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(mint());

    expect(response?.status).toBe(403);
    expect(await readJson(response)).toMatchObject({ code: "email_unverified", ok: false });
    expect(mintOrRefreshFrontierPlaylist).not.toHaveBeenCalled();
    expect(takeWaitUntilPromises()).toEqual([]);
  });

  it.each([
    ["mint_cap_reached", "mint_cap_reached"],
    ["spotify_down", "frontier_sync_failed"],
    ["recommendations_unavailable", "frontier_sync_failed"],
  ])("503s a failed mint (%s) as %s and queues no cover", async (reason, code) => {
    mintOrRefreshFrontierPlaylist.mockResolvedValue({ ok: false, reason });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(mint());

    expect(response?.status).toBe(503);
    expect(await readJson(response)).toMatchObject({ code, ok: false });
    expect(takeWaitUntilPromises()).toEqual([]);
  });

  it("refuses a request the mutation guard rejects before minting", async () => {
    requireAccountMutation.mockResolvedValue(
      Response.json(
        { code: "csrf_required", message: "Invalid account mutation token", ok: false },
        { status: 403 },
      ),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(mint());

    expect(response?.status).toBe(403);
    expect(await readJson(response)).toMatchObject({ code: "csrf_required", ok: false });
    expect(mintOrRefreshFrontierPlaylist).not.toHaveBeenCalled();
  });
});

describe("GET /me/frontier-editions/{number} (get_private_frontier_edition)", () => {
  it("returns the signed-in user's edition by number", async () => {
    getFrontierEdition.mockResolvedValue({ summary: SUMMARY, tracks: [TRACK] });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/frontier-editions/3"));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ edition: SUMMARY, ok: true, tracks: [TRACK] });
    expect(getFrontierEdition).toHaveBeenCalledWith("user-1", 3);
  });

  it.each(["0", "-1", "abc"])(
    "404s edition_not_found for the impossible number %s without reading editions",
    async (number) => {
      const { handleOrpc } = await import("./orpc");
      const response = await handleOrpc(get(`/me/frontier-editions/${number}`));

      expect(response?.status).toBe(404);
      expect(await readJson(response)).toMatchObject({
        code: "frontier_edition_not_found",
        ok: false,
      });
      expect(getFrontierEdition).not.toHaveBeenCalled();
    },
  );

  it("404s edition_not_found when the user holds no edition with that number", async () => {
    getFrontierEdition.mockResolvedValue(undefined);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/frontier-editions/9"));

    expect(response?.status).toBe(404);
    expect(await readJson(response)).toMatchObject({
      code: "frontier_edition_not_found",
      ok: false,
    });
    expect(getFrontierEdition).toHaveBeenCalledWith("user-1", 9);
  });

  it("refuses a signed-out request before reading editions", async () => {
    requirePublicUser.mockResolvedValue(
      Response.json(
        { code: "auth_required", message: "Sign in to use this private account route", ok: false },
        { status: 401 },
      ),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/frontier-editions/3"));

    expect(response?.status).toBe(401);
    expect(await readJson(response)).toMatchObject({ code: "auth_required", ok: false });
    expect(getFrontierEdition).not.toHaveBeenCalled();
  });
});

describe("GET /me/frontier-editions (list_private_frontier_editions)", () => {
  it("lists only the signed-in user's editions", async () => {
    getFrontierEditions.mockResolvedValue([SUMMARY]);

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/frontier-editions"));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ editions: [SUMMARY], ok: true });
    expect(getFrontierEditions).toHaveBeenCalledWith("user-1");
  });

  it("refuses a signed-out request before listing editions", async () => {
    requirePublicUser.mockResolvedValue(
      Response.json(
        { code: "auth_required", message: "Sign in to use this private account route", ok: false },
        { status: 401 },
      ),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/frontier-editions"));

    expect(response?.status).toBe(401);
    expect(getFrontierEditions).not.toHaveBeenCalled();
  });

  it("answers a failed edition read with a server fault, not an empty list", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    getFrontierEditions.mockRejectedValue(new Error("database unavailable"));

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/frontier-editions"));

    expect(response?.status).toBe(500);
    expect(await readJson(response)).toEqual({
      code: "error",
      message: "Internal error",
      ok: false,
    });
  });
});
