import { type MixcloudAuthStartResponse, type YouTubeAuthStartResponse } from "@fluncle/contracts";
import { adminApiGet } from "../api";

export function startMixtapeMixcloudAuth(): Promise<MixcloudAuthStartResponse> {
  return adminApiGet<MixcloudAuthStartResponse>("/api/v1/admin/mixcloud/auth/start");
}

export function startMixtapeYoutubeAuth(): Promise<YouTubeAuthStartResponse> {
  return adminApiGet<YouTubeAuthStartResponse>("/api/v1/admin/youtube/auth/start");
}
