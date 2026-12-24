import { type VideoArtifact, VIDEO_ARTIFACTS } from "@fluncle/contracts/video-bundle";

export type { VideoArtifact };

export const MAX_PRESIGN_VIDEO_FIELDS = Object.keys(VIDEO_ARTIFACTS).length * 2;

export function artifactByField(field: string): VideoArtifact | undefined {
  return Object.values(VIDEO_ARTIFACTS).find((artifact) => artifact.field === field);
}

export type RenderManifestStamps = {
  grain?: string;
  model?: string;

  palette?: string;

  plateSubject?: string;
  reasoning?: string;
  register?: string;

  structure?: string;
  vehicle?: string;
};

const MANIFEST_STAMP_KEYS = [
  "grain",
  "model",
  "palette",
  "plateSubject",
  "reasoning",
  "register",
  "vehicle",
] as const;

export async function readRenderManifestStamps(
  bucket: Pick<R2Bucket, "get">,
  logId: string,
): Promise<RenderManifestStamps> {
  try {
    const object = await bucket.get(`${logId}/${VIDEO_ARTIFACTS.render.name}`);

    if (!object) {
      return {};
    }

    const manifest = (await object.json()) as Record<string, unknown>;
    const stamps: RenderManifestStamps = {};

    for (const key of MANIFEST_STAMP_KEYS) {
      const value = manifest[key];

      if (typeof value === "string" && value.trim()) {
        stamps[key] = value.trim().slice(0, 120);
      }
    }

    const structure = manifest.structure;

    if (structure !== null && typeof structure === "object") {
      const dominant = (structure as Record<string, unknown>).dominant;

      if (typeof dominant === "string" && dominant.trim()) {
        stamps.structure = dominant.trim().slice(0, 120);
      }
    }

    return stamps;
  } catch {
    return {};
  }
}
