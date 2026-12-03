import {
  type GalaxiesResponse,
  type GalaxyListItem,
  type GalaxyResponse,
  type TrackListItem,
} from "@fluncle/contracts";
import { publicApiGet } from "../api";

export async function galaxiesListCommand(): Promise<GalaxyListItem[]> {
  const response = await publicApiGet<GalaxiesResponse>("/api/v1/galaxies");
  return response.galaxies;
}

export async function galaxyGetCommand(
  slug: string,
): Promise<{ findings: TrackListItem[]; galaxy: GalaxyListItem }> {
  const response = await publicApiGet<GalaxyResponse>(
    `/api/v1/galaxies/${encodeURIComponent(slug)}`,
  );
  return { findings: response.findings, galaxy: response.galaxy };
}
