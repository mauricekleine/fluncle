import { logEvent } from "./log";

const SPOTIFY_EMBED_BASE_URL = "https://open.spotify.com/embed/track";
const SPOTIFY_EMBED_TIMEOUT_MS = 5_000;
const NEXT_DATA_PATTERN =
  /<script\s+id="__NEXT_DATA__"\s+type="application\/json">([\s\S]*?)<\/script>/;

export type SpotifyEmbedTrackMetadata = {
  albumImageUrl: null | string;
  artists: Array<{ id: null | string; name: string }>;
  durationMs: number;
  spotifyTrackId: string;
  title: string;
};

type EmbedArtist = { name?: unknown; uri?: unknown };
type EmbedImage = { maxWidth?: unknown; url?: unknown; width?: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseArtistId(uri: unknown): null | string {
  if (typeof uri !== "string") {
    return null;
  }
  const match = /^spotify:artist:([A-Za-z0-9]+)$/.exec(uri.trim());
  return match?.[1] ?? null;
}

function selectEmbedImageUrl(entity: Record<string, unknown>): null | string {
  const visualIdentity = isRecord(entity.visualIdentity) ? entity.visualIdentity : null;
  const coverArt = isRecord(entity.coverArt) ? entity.coverArt : null;
  const raw = Array.isArray(visualIdentity?.image)
    ? visualIdentity.image
    : Array.isArray(coverArt?.sources)
      ? coverArt.sources
      : [];
  let bestUrl: null | string = null;
  let bestWidth = -1;
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const candidate = item as EmbedImage;
    if (typeof candidate.url !== "string" || !candidate.url.startsWith("https://")) {
      continue;
    }
    const width =
      typeof candidate.maxWidth === "number"
        ? candidate.maxWidth
        : typeof candidate.width === "number"
          ? candidate.width
          : 0;
    if (width >= bestWidth) {
      bestWidth = width;
      bestUrl = candidate.url;
    }
  }
  return bestUrl;
}

function extractEmbedEntity(html: string): null | Record<string, unknown> {
  const match = NEXT_DATA_PATTERN.exec(html);
  const rawJson = match?.[1];
  if (!rawJson) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.props) || !isRecord(parsed.props.pageProps)) {
    return null;
  }
  const state = isRecord(parsed.props.pageProps.state) ? parsed.props.pageProps.state : null;
  const data = isRecord(state?.data) ? state.data : null;
  return isRecord(data?.entity) ? data.entity : null;
}

function parseEmbedArtists(rawArtists: unknown): Array<{ id: null | string; name: string }> {
  if (!Array.isArray(rawArtists)) {
    return [];
  }
  const artists: Array<{ id: null | string; name: string }> = [];
  for (const item of rawArtists) {
    if (!isRecord(item)) {
      continue;
    }
    const artist = item as EmbedArtist;
    if (typeof artist.name === "string" && artist.name.trim()) {
      artists.push({
        id: parseArtistId(artist.uri),
        name: artist.name.trim(),
      });
    }
  }
  return artists;
}

export function parseSpotifyEmbedTrackHtml(
  html: string,
  expectedTrackId: string,
): null | SpotifyEmbedTrackMetadata {
  const entity = extractEmbedEntity(html);
  if (!entity) {
    return null;
  }

  const trackId =
    typeof entity.id === "string"
      ? entity.id.trim()
      : typeof entity.uri === "string" && entity.uri.startsWith("spotify:track:")
        ? entity.uri.slice("spotify:track:".length).trim()
        : "";
  if (trackId !== expectedTrackId) {
    return null;
  }

  const title = typeof entity.name === "string" ? entity.name.trim() : "";
  const durationMs =
    typeof entity.duration === "number" && Number.isFinite(entity.duration) && entity.duration > 0
      ? Math.round(entity.duration)
      : null;
  const artists = parseEmbedArtists(entity.artists);
  if (!title || durationMs === null || artists.length === 0) {
    return null;
  }

  return {
    albumImageUrl: selectEmbedImageUrl(entity),
    artists,
    durationMs,
    spotifyTrackId: trackId,
    title,
  };
}

export async function fetchSpotifyEmbedTrackMetadata(
  trackId: string,
  fetchFn: typeof fetch = fetch,
): Promise<null | SpotifyEmbedTrackMetadata> {
  const clean = trackId.trim();
  if (!/^[A-Za-z0-9]{22}$/.test(clean)) {
    return null;
  }
  try {
    const response = await fetchFn(`${SPOTIFY_EMBED_BASE_URL}/${encodeURIComponent(clean)}`, {
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": "Mozilla/5.0 (compatible; FluncleBot/1.0)",
      },
      signal: AbortSignal.timeout(SPOTIFY_EMBED_TIMEOUT_MS),
    });
    if (!response.ok) {
      logEvent("warn", "anchor.spotify-embed-http-error", {
        spotifyTrackId: clean,
        status: response.status,
      });
      return null;
    }
    const html = await response.text();
    const parsed = parseSpotifyEmbedTrackHtml(html, clean);
    if (!parsed) {
      logEvent("warn", "anchor.spotify-embed-parse-failed", { spotifyTrackId: clean });
    }
    return parsed;
  } catch (error) {
    logEvent("warn", "anchor.spotify-embed-failed", { error, spotifyTrackId: clean });
    return null;
  }
}
