import { type TrackListItem } from "@fluncle/contracts";
import { buildMixtapeCoverUrl, type MixtapeCoverSize } from "@fluncle/contracts/util/mixtape-cover";
import { API_BASE, FOUND_BASE } from "@/config";

export { type MixtapeCoverSize } from "@fluncle/contracts/util/mixtape-cover";

const COVER_TRANSFORM = `${FOUND_BASE}/cdn-cgi/image/width=640,`;
const OWNED_SOURCE = `/${FOUND_BASE}/`;
const ROW_WIDTHS = [64, 128, 168, 300];

export function archiveArtworkUrl(url: string | undefined, pixels: number): string | undefined {
  if (!url?.startsWith(COVER_TRANSFORM)) {
    return url;
  }

  const sourceAt = url.indexOf(OWNED_SOURCE, COVER_TRANSFORM.length);
  if (sourceAt < 0) {
    return url;
  }

  const options = url.slice(COVER_TRANSFORM.length, sourceAt);
  const source = url.slice(sourceAt + OWNED_SOURCE.length);
  if (
    !/^format=auto(?:,(?!width=)[a-z-]+=[\w.-]+)*$/.test(options) ||
    !/^(?:albums|artists|labels)\/(?:[\w-]+\/)*[\w-]+\.\w+(?:\?[^\s]*)?$/.test(source)
  ) {
    return url;
  }

  const width = ROW_WIDTHS.find((size) => size >= pixels);
  return width ? url.replace("width=640", `width=${width}`) : url;
}

const MT = `${FOUND_BASE}/cdn-cgi/media`;

function cleanMaster(logId: string) {
  return `${FOUND_BASE}/${logId}/footage.mp4`;
}

function videoPoster(logId: string, videoSquaredAt: string) {
  const epoch = Date.parse(videoSquaredAt);
  const version = Number.isNaN(epoch) ? 1 : epoch;
  return `${MT}/mode=frame,time=0s,format=jpg/${cleanMaster(logId)}?v=${version}`;
}

function videoMaster(logId: string) {
  return cleanMaster(logId);
}

function previewProxy(idOrLogId: string) {
  return `${API_BASE}/api/v1/preview/${idOrLogId}`;
}

export type CardMedia =
  | {
      kind: "video";
      videoUrl: string;
      posterUrl: string;

      hasAudio: false;
      previewUrl: string | undefined;
    }
  | { kind: "cover"; coverUrl: string | undefined; previewUrl: string | undefined };

export function hasRender(
  f: TrackListItem,
): f is TrackListItem & { logId: string; videoSquaredAt: string } {
  return Boolean(f.logId && f.videoSquaredAt);
}

export function resolveCardMedia(f: TrackListItem): CardMedia {
  const id = f.logId ?? f.trackId;

  const previewUrl =
    f.title.trim().length > 0 && f.artists.length > 0 ? previewProxy(id) : undefined;
  if (hasRender(f)) {
    return {
      hasAudio: false,
      kind: "video",
      posterUrl: videoPoster(f.logId, f.videoSquaredAt),
      previewUrl,
      videoUrl: videoMaster(f.logId),
    };
  }
  return {
    coverUrl: f.albumImageUrl,
    kind: "cover",
    previewUrl,
  };
}

export function radioArtworkUrl(f: TrackListItem): string | undefined {
  if (f.albumImageUrl) {
    return f.albumImageUrl;
  }

  return f.logId && f.videoSquaredAt ? videoPoster(f.logId, f.videoSquaredAt) : undefined;
}

export function mixtapeCoverUrl(logId: string, size: MixtapeCoverSize = "square"): string {
  return buildMixtapeCoverUrl(API_BASE, logId, size);
}
