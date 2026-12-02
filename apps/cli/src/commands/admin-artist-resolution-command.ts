import { adminContractRequest } from "../admin-contract-api";

export async function listArtistsCommand(limit: number, cursor?: string) {
  return adminContractRequest("list_unresolved_artists", {
    limit: String(limit),
    ...(cursor ? { cursor } : {}),
  });
}

export async function resolveArtistCommand(artistId: string) {
  return adminContractRequest("resolve_artist", { artistId });
}
