import { type MixtapeDTO, type MixtapesResponse } from "@fluncle/contracts";
import { publicApiGet } from "../api";

export async function mixtapesCommand(): Promise<MixtapeDTO[]> {
  const response = await publicApiGet<MixtapesResponse>("/api/v1/mixtapes");

  return response.mixtapes;
}
