import { type GalaxyListItem } from "@fluncle/contracts";
import {
  adminContractRequest,
  type AdminContractInput,
  type AdminContractResponse,
} from "../admin-contract-api";

export { galaxiesListCommand, galaxyGetCommand } from "./public-galaxies";
export type { GalaxyListItem };
export type GalaxyAdminItem = AdminContractResponse<"list_galaxies_admin">["galaxies"][number];

export async function galaxyMapReadCommand(): Promise<GalaxyAdminItem[]> {
  const response = await adminContractRequest("list_galaxies_admin", undefined);
  return response.galaxies;
}

export async function galaxyEmbeddingsCommand(
  options: AdminContractInput<"list_track_embeddings">,
) {
  return adminContractRequest("list_track_embeddings", {
    cursor: options.cursor || undefined,
    limit: options.limit || undefined,
  });
}

export async function galaxyMapWriteCommand(
  clusters: AdminContractInput<"update_galaxy_map">["clusters"],
): Promise<GalaxyAdminItem[]> {
  const response = await adminContractRequest("update_galaxy_map", { clusters });
  return response.galaxies;
}
