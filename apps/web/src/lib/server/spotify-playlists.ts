import { spotifyFetch } from "./spotify";
import { type SpotifyConsumer } from "./spotify-budget";

export function createSpotifyPlaylist(
  accessToken: string,
  playlist: { description: string; name: string; public: boolean },
): Promise<Response> {
  const { description, name, public: isPublic } = playlist;

  return spotifyFetch("/me/playlists", accessToken, {
    body: JSON.stringify({ description, name, public: isPublic }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
}

export function replaceSpotifyPlaylistItems(
  accessToken: string,
  playlistId: string,
  uris: readonly string[],
  consumer?: SpotifyConsumer,
): Promise<Response> {
  return spotifyFetch(
    `/playlists/${playlistId}/items`,
    accessToken,
    {
      body: JSON.stringify({ uris }),
      headers: { "Content-Type": "application/json" },
      method: "PUT",
    },
    true,
    true,
    consumer,
  );
}
