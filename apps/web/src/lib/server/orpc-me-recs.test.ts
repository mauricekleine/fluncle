import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiUrl, jsonRequest, readJson, warmOrpcRouter } from "./orpc-test-kit";

const requirePublicUser = vi.fn();
const requireAccountMutation = vi.fn();
const enforceRateLimit = vi.fn();
const listRecSeeds = vi.fn();
const saveRecSeed = vi.fn();
const deleteRecSeed = vi.fn();
const listRecommendations = vi.fn();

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

vi.mock("./rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rate-limit")>();

  return {
    ...actual,
    enforceRateLimit: (...args: unknown[]) => enforceRateLimit(...args),
  };
});

vi.mock("./recommendations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./recommendations")>();

  return {
    ...actual,
    deleteRecSeed: (...args: unknown[]) => deleteRecSeed(...args),
    listRecSeeds: (...args: unknown[]) => listRecSeeds(...args),
    listRecommendations: (...args: unknown[]) => listRecommendations(...args),
    saveRecSeed: (...args: unknown[]) => saveRecSeed(...args),
  };
});

const USER = {
  createdAt: "2026-01-01T00:00:00.000Z",
  emailVerified: true,
  id: "user-1",
  username: "fan",
};

const SEED = {
  addedAt: "2026-11-01T00:00:00.000Z",
  artists: ["Ashen Relay"],
  logId: "001.1.1A",
  title: "Low Orbit",
  trackId: "track-1",
};

const RECOMMENDATIONS = {
  catalogue: [],
  findings: [
    {
      artists: ["Ashen Relay"],
      logId: "002.1.2B",
      previewable: true,
      similarity: 0.91,
      title: "High Orbit",
      trackId: "track-2",
    },
  ],
  ok: true,
  seedsSkipped: [],
  seedsUsed: 1,
};

function jsonError(status: number, code: string, message: string): Response {
  return Response.json({ code, message, ok: false }, { status });
}

function get(path: string): Request {
  return new Request(apiUrl(path), { method: "GET" });
}

function remove(path: string): Request {
  return new Request(apiUrl(path), {
    headers: { "Content-Type": "application/json" },
    method: "DELETE",
  });
}

function signIn(): void {
  requirePublicUser.mockResolvedValue(USER);
  requireAccountMutation.mockResolvedValue(USER);
}

warmOrpcRouter();

beforeEach(() => {
  for (const fn of [
    requirePublicUser,
    requireAccountMutation,
    enforceRateLimit,
    listRecSeeds,
    saveRecSeed,
    deleteRecSeed,
    listRecommendations,
  ]) {
    fn.mockReset();
  }
  enforceRateLimit.mockResolvedValue(undefined);
});

describe("GET /me/rec-seeds (list_private_rec_seeds)", () => {
  it("lists the signed-in user's seeds", async () => {
    signIn();
    listRecSeeds.mockResolvedValueOnce({ ok: true, seeds: [SEED] });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/rec-seeds"));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, seeds: [SEED] });
    expect(listRecSeeds.mock.calls[0]?.[0]).toMatchObject({ id: "user-1" });
  });

  it("refuses a signed-out request before reading seeds", async () => {
    requirePublicUser.mockResolvedValueOnce(
      jsonError(401, "auth_required", "Sign in to use this private account route"),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/rec-seeds"));

    expect(response?.status).toBe(401);
    expect(listRecSeeds).not.toHaveBeenCalled();
  });
});

describe("POST /me/rec-seeds (save_private_rec_seed)", () => {
  it("saves a seed and passes the body to the helper", async () => {
    signIn();
    const seed = { addedAt: SEED.addedAt, logId: SEED.logId, trackId: SEED.trackId };
    saveRecSeed.mockResolvedValueOnce({ ok: true, seed });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      jsonRequest(apiUrl("/me/rec-seeds"), "POST", { trackId: "track-1" }),
    );

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, seed });
    expect(saveRecSeed.mock.calls[0]?.[1]).toEqual({ trackId: "track-1" });
  });

  it("carries the helper's track_not_found/404 body", async () => {
    signIn();
    saveRecSeed.mockResolvedValueOnce(jsonError(404, "track_not_found", "No track by that id"));

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      jsonRequest(apiUrl("/me/rec-seeds"), "POST", { trackId: "missing" }),
    );

    expect(response?.status).toBe(404);
    expect(await readJson(response)).toEqual({
      code: "track_not_found",
      message: "No track by that id",
      ok: false,
    });
  });

  it("refuses a write the mutation guard rejects before saving", async () => {
    requireAccountMutation.mockResolvedValueOnce(
      jsonError(403, "csrf_required", "Invalid account mutation token"),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      jsonRequest(apiUrl("/me/rec-seeds"), "POST", { trackId: "track-1" }),
    );

    expect(response?.status).toBe(403);
    expect(saveRecSeed).not.toHaveBeenCalled();
  });
});

describe("DELETE /me/rec-seeds/{trackId} (delete_private_rec_seed)", () => {
  it("removes the seed named by the path", async () => {
    signIn();
    deleteRecSeed.mockResolvedValueOnce({ ok: true });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(remove("/me/rec-seeds/track-1"));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true });
    expect(deleteRecSeed.mock.calls[0]?.[1]).toBe("track-1");
  });

  it("carries the helper's track_not_found/404 body", async () => {
    signIn();
    deleteRecSeed.mockResolvedValueOnce(jsonError(404, "track_not_found", "No track by that id"));

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(remove("/me/rec-seeds/missing"));

    expect(response?.status).toBe(404);
  });

  it("refuses a write the mutation guard rejects before deleting", async () => {
    requireAccountMutation.mockResolvedValueOnce(
      jsonError(403, "csrf_required", "Invalid account mutation token"),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(remove("/me/rec-seeds/track-1"));

    expect(response?.status).toBe(403);
    expect(deleteRecSeed).not.toHaveBeenCalled();
  });
});

describe("GET /me/recommendations (list_private_recommendations)", () => {
  it("charges the per-user read limit and serves the recommendations", async () => {
    signIn();
    listRecommendations.mockResolvedValueOnce(RECOMMENDATIONS);

    const { RECOMMENDATIONS_RATE_LIMIT, RECOMMENDATIONS_RATE_WINDOW_MS } =
      await import("./recommendations");
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/recommendations"));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual(RECOMMENDATIONS);
    expect(enforceRateLimit).toHaveBeenCalledTimes(1);
    expect(enforceRateLimit.mock.calls[0]?.[0]).toMatchObject({
      action: "account.recs.read",
      limit: RECOMMENDATIONS_RATE_LIMIT,
      userId: "user-1",
      windowMs: RECOMMENDATIONS_RATE_WINDOW_MS,
    });
  });

  it("429s a spent read window without computing recommendations", async () => {
    signIn();
    enforceRateLimit.mockResolvedValueOnce(
      jsonError(429, "rate_limited", "Too many requests. Try again later."),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/recommendations"));

    expect(response?.status).toBe(429);
    expect(await readJson(response)).toEqual({
      code: "rate_limited",
      message: "Too many requests. Try again later.",
      ok: false,
    });
    expect(listRecommendations).not.toHaveBeenCalled();
  });

  it("carries the helper's email_unverified/403 body", async () => {
    signIn();
    listRecommendations.mockResolvedValueOnce(
      jsonError(403, "email_unverified", "Verify your email to get your recommendations."),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/recommendations"));

    expect(response?.status).toBe(403);
    expect(await readJson(response)).toEqual({
      code: "email_unverified",
      message: "Verify your email to get your recommendations.",
      ok: false,
    });
  });

  it("refuses a signed-out request before charging the limit", async () => {
    requirePublicUser.mockResolvedValueOnce(
      jsonError(401, "auth_required", "Sign in to use this private account route"),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/recommendations"));

    expect(response?.status).toBe(401);
    expect(enforceRateLimit).not.toHaveBeenCalled();
    expect(listRecommendations).not.toHaveBeenCalled();
  });

  it("answers a failed recommendation read with a server fault, not an empty list", async () => {
    signIn();
    vi.spyOn(console, "error").mockImplementation(() => {});
    listRecommendations.mockRejectedValueOnce(new Error("database unavailable"));

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(get("/me/recommendations"));

    expect(response?.status).toBe(500);
  });
});
