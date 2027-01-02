import { describe, expect, it, vi } from "vitest";

import { fetchSpotifyEmbedTrackMetadata, parseSpotifyEmbedTrackHtml } from "./spotify-embed";

function embedHtml(entity: unknown): string {
  const payload = JSON.stringify({
    props: { pageProps: { state: { data: { entity } } } },
  });
  return `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${payload}</script></body></html>`;
}

describe("parseSpotifyEmbedTrackHtml", () => {
  it("extracts track metadata, artist IDs, and highest-resolution cover art from __NEXT_DATA__", () => {
    const html = embedHtml({
      artists: [
        { name: "Etherwood", uri: "spotify:artist:4A1b2C3d4E5f6G7h8I9j0K" },
        { name: "S.P.Y", uri: "invalid-uri" },
      ],
      duration: 261_800,
      id: "7gSQv1OHpkIoAdUiRLdmI6",
      name: "Weightless",
      uri: "spotify:track:7gSQv1OHpkIoAdUiRLdmI6",
      visualIdentity: {
        image: [
          { maxWidth: 64, url: "https://image-cdn-ak.spotifycdn.com/image/small" },
          { maxWidth: 640, url: "https://image-cdn-ak.spotifycdn.com/image/large" },
          { maxWidth: 300, url: "https://image-cdn-ak.spotifycdn.com/image/medium" },
        ],
      },
    });

    expect(parseSpotifyEmbedTrackHtml(html, "7gSQv1OHpkIoAdUiRLdmI6")).toEqual({
      albumImageUrl: "https://image-cdn-ak.spotifycdn.com/image/large",
      artists: [
        { id: "4A1b2C3d4E5f6G7h8I9j0K", name: "Etherwood" },
        { id: null, name: "S.P.Y" },
      ],
      durationMs: 261_800,
      spotifyTrackId: "7gSQv1OHpkIoAdUiRLdmI6",
      title: "Weightless",
    });
  });

  it("rejects mismatched track IDs, missing duration, empty artists, and malformed HTML", () => {
    expect(
      parseSpotifyEmbedTrackHtml(
        embedHtml({
          artists: [{ name: "Etherwood" }],
          duration: 261_800,
          id: "0000000000000000000000",
          name: "Weightless",
        }),
        "7gSQv1OHpkIoAdUiRLdmI6",
      ),
    ).toBeNull();
    expect(
      parseSpotifyEmbedTrackHtml(
        embedHtml({
          artists: [{ name: "Etherwood" }],
          duration: 0,
          id: "7gSQv1OHpkIoAdUiRLdmI6",
          name: "Weightless",
        }),
        "7gSQv1OHpkIoAdUiRLdmI6",
      ),
    ).toBeNull();
    expect(
      parseSpotifyEmbedTrackHtml(
        embedHtml({
          artists: [],
          duration: 261_800,
          id: "7gSQv1OHpkIoAdUiRLdmI6",
          name: "Weightless",
        }),
        "7gSQv1OHpkIoAdUiRLdmI6",
      ),
    ).toBeNull();
    expect(
      parseSpotifyEmbedTrackHtml("<html>no next data</html>", "7gSQv1OHpkIoAdUiRLdmI6"),
    ).toBeNull();
  });
});

describe("fetchSpotifyEmbedTrackMetadata", () => {
  it("returns parsed metadata on 200 OK and returns null on invalid IDs, HTTP errors, or network errors", async () => {
    const html = embedHtml({
      artists: [{ name: "Etherwood", uri: "spotify:artist:4A1b2C3d4E5f6G7h8I9j0K" }],
      duration: 261_800,
      id: "7gSQv1OHpkIoAdUiRLdmI6",
      name: "Weightless",
    });
    const okFetch = vi.fn(
      async () => new Response(html, { status: 200 }),
    ) as unknown as typeof fetch;

    expect(await fetchSpotifyEmbedTrackMetadata("7gSQv1OHpkIoAdUiRLdmI6", okFetch)).toEqual({
      albumImageUrl: null,
      artists: [{ id: "4A1b2C3d4E5f6G7h8I9j0K", name: "Etherwood" }],
      durationMs: 261_800,
      spotifyTrackId: "7gSQv1OHpkIoAdUiRLdmI6",
      title: "Weightless",
    });

    expect(await fetchSpotifyEmbedTrackMetadata("not-a-spotify-id", okFetch)).toBeNull();

    const failFetch = vi.fn(
      async () => new Response("blocked", { status: 429 }),
    ) as unknown as typeof fetch;
    expect(await fetchSpotifyEmbedTrackMetadata("7gSQv1OHpkIoAdUiRLdmI6", failFetch)).toBeNull();

    const throwFetch = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await fetchSpotifyEmbedTrackMetadata("7gSQv1OHpkIoAdUiRLdmI6", throwFetch)).toBeNull();
  });
});
