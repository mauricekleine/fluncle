import { adminContractRequest } from "../admin-contract-api";
import {
  buildBioBody,
  type EntityBioDraft,
  type EntityBioResult,
  type EntityBioWorkItem,
} from "./admin-artists";

export async function describeAlbumCommand(
  slug: string,
  options: { bio: string; dryRun?: boolean; finalAttempt?: boolean; promptVersion?: number },
): Promise<EntityBioResult> {
  return adminContractRequest("describe_album", { slug, ...buildBioBody(options) });
}

export async function draftAlbumBioCommand(slug: string): Promise<EntityBioDraft> {
  return adminContractRequest("draft_album_bio", { slug });
}

export async function albumsBioQueueCommand(limit: number): Promise<EntityBioWorkItem[]> {
  const response = await adminContractRequest("list_albums_missing_bio", { limit: String(limit) });

  return response.albums;
}
