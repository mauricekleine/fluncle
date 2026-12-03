import { type TrackGetResponse, type TrackListItem } from "@fluncle/contracts";
import { publicApiGet } from "../api";

export type TrackGetResult = TrackGetResponse;

export async function trackGetCommand(idOrLogId: string): Promise<TrackGetResult> {
  return publicApiGet<TrackGetResult>(`/api/v1/tracks/${encodeURIComponent(idOrLogId)}`);
}

export type TrackSimilarResult = { findings: TrackListItem[]; ok: true };

export async function trackSimilarCommand(
  idOrLogId: string,
  limit?: number,
): Promise<TrackSimilarResult> {
  const query = limit === undefined ? "" : `?limit=${encodeURIComponent(String(limit))}`;

  return publicApiGet<TrackSimilarResult>(
    `/api/v1/tracks/${encodeURIComponent(idOrLogId)}/similar${query}`,
  );
}
