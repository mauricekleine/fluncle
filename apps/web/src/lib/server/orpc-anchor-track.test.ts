import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_TOKEN, readJson, req, setAdminTokenEnv, warmOrpcRouter } from "./orpc-test-kit";

const anchorTrackMock = vi.fn();

vi.mock("./anchor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./anchor")>();

  return { ...actual, anchorTrack: (...args: unknown[]) => anchorTrackMock(...args) };
});

const PATH = "/admin/catalogue/anchor";

beforeAll(() => {
  setAdminTokenEnv();
});

warmOrpcRouter();

beforeEach(() => {
  anchorTrackMock.mockReset();
});

describe("oRPC anchor_track (POST /admin/catalogue/anchor)", () => {
  it("401s with no admin token (the adminAuth tier)", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      req(PATH, "POST", undefined, { candidates: [], trackId: "mb_x" }),
    );

    expect(response?.status).toBe(401);
    expect(anchorTrackMock).not.toHaveBeenCalled();
  });

  it("returns 413 for a request body over the API limit", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      req(PATH, "POST", undefined, { candidates: [], trackId: "x".repeat(2 * 1024 * 1024) }),
    );

    expect(response?.status).toBe(413);
    expect(anchorTrackMock).not.toHaveBeenCalled();
  });

  it("leaves a file route's request body available to its handler", async () => {
    const { handleOrpc } = await import("./orpc");
    const body = new FormData();
    body.set("file", new Blob(["audio"]));
    const request = new Request("https://www.fluncle.com/api/v1/admin/tracks/example/preview", {
      body,
      method: "POST",
    });

    expect(await handleOrpc(request)).toBeNull();
    expect(((await request.formData()).get("file") as Blob).size).toBe(5);
  });

  it("lets the AGENT token anchor and returns the verdict envelope", async () => {
    anchorTrackMock.mockResolvedValueOnce({ anchored: true, verifiedBy: "isrc" });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      req(PATH, "POST", AGENT_TOKEN, {
        candidates: [
          {
            artists: [{ id: "sp-1", name: "Etherwood" }],
            durationMs: 261_000,
            isrc: "GBCJY1300173",
            spotifyTrackId: "spot001",
            title: "Weightless",
          },
        ],
        trackId: "mb_rec-1",
      }),
    );

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ anchored: true, ok: true, verifiedBy: "isrc" });
    expect(anchorTrackMock).toHaveBeenCalledWith(
      "mb_rec-1",
      [
        expect.objectContaining({
          isrc: "GBCJY1300173",
          spotifyTrackId: "spot001",
          title: "Weightless",
        }),
      ],
      { paidResultToken: undefined },
    );
  });

  it("passes a paid result token to the anchor gate", async () => {
    anchorTrackMock.mockResolvedValueOnce({ anchored: false, verifiedBy: null });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      req(PATH, "POST", AGENT_TOKEN, {
        candidates: [],
        paidResultToken: "signed-result",
        trackId: "mb_paid",
      }),
    );

    expect(response?.status).toBe(200);
    expect(anchorTrackMock).toHaveBeenCalledWith("mb_paid", [], {
      paidResultToken: "signed-result",
    });
  });

  it("normalises a candidate's uri/url to a bare Spotify id", async () => {
    anchorTrackMock.mockResolvedValueOnce({ anchored: false, verifiedBy: null });

    const { handleOrpc } = await import("./orpc");
    await handleOrpc(
      req(PATH, "POST", AGENT_TOKEN, {
        candidates: [
          { artists: [], title: "From URI", uri: "spotify:track:fromUri01" },
          {
            artists: [],
            title: "From URL",
            url: "https://open.spotify.com/track/fromUrl02?si=abc",
          },
        ],
        trackId: "mb_norm",
      }),
    );

    const passed = anchorTrackMock.mock.calls[0]?.[1] as { spotifyTrackId: string }[];
    expect(passed.map((candidate) => candidate.spotifyTrackId)).toEqual(["fromUri01", "fromUrl02"]);
  });

  it("rejects a candidate carrying none of spotifyTrackId/uri/url at the boundary (the refine)", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      req(PATH, "POST", AGENT_TOKEN, {
        candidates: [{ artists: [], title: "No id at all" }],
        trackId: "mb_bad",
      }),
    );

    expect(response?.status).toBe(400);
    expect(anchorTrackMock).not.toHaveBeenCalled();
  });

  it("maps not_found → 404", async () => {
    const { AnchorTrackError } = await import("./anchor");
    anchorTrackMock.mockRejectedValueOnce(
      new AnchorTrackError("not_found", "No track with id mb_x"),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      req(PATH, "POST", AGENT_TOKEN, { candidates: [], trackId: "mb_x" }),
    );

    expect(response?.status).toBe(404);
  });

  it("maps certified → 409", async () => {
    const { AnchorTrackError } = await import("./anchor");
    anchorTrackMock.mockRejectedValueOnce(new AnchorTrackError("certified", "Track is certified"));

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      req(PATH, "POST", AGENT_TOKEN, { candidates: [], trackId: "spotifyFinding" }),
    );

    expect(response?.status).toBe(409);
  });

  it("maps already_anchored → 409", async () => {
    const { AnchorTrackError } = await import("./anchor");
    anchorTrackMock.mockRejectedValueOnce(
      new AnchorTrackError("already_anchored", "Track already carries a Spotify anchor"),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      req(PATH, "POST", AGENT_TOKEN, { candidates: [], trackId: "mb_x" }),
    );

    expect(response?.status).toBe(409);
  });
});
