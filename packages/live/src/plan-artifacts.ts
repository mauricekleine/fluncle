import { type PlanEntry } from "./contract.ts";
import {
  extractScene,
  resolveSceneTextureUrls,
  sceneFromArtifact,
  type Scene,
} from "./glass/scene-extract.ts";

type ArtifactProps = {
  audio?: { bpm?: number };
  palette?: PlanEntry["palette"];
  seed?: number;
  track?: {
    title?: string;
    artists?: string[];
    bpm?: number;
    discoveredAt?: string;
    durationMs?: number;
    artworkUrl?: string;
  };
};

type ArtifactComposition = { status: "read"; scene: Scene } | { status: "unavailable" | "failed" };

async function readProps(url: string): Promise<ArtifactProps | undefined> {
  try {
    const response = await fetch(url);
    if (response.ok) {
      return (await response.json()) as ArtifactProps;
    }
  } catch {}
}

async function readSceneArtifact(
  url: string,
): Promise<{ artifactScene: Scene | null; scenePalette?: string[] }> {
  try {
    const response = await fetch(url);
    if (response.ok) {
      const scene = (await response.json()) as { palette?: string[] };
      const scenePalette =
        Array.isArray(scene.palette) && scene.palette.length >= 4 ? scene.palette : undefined;
      return { artifactScene: sceneFromArtifact(scene), scenePalette };
    }
  } catch {}
  return { artifactScene: null };
}

async function readComposition(
  url: string,
  logId: string,
  artworkUrl: string | null,
  base: string,
  artifactScene: Scene | null,
): Promise<ArtifactComposition> {
  if (artifactScene) {
    return {
      scene: resolveSceneTextureUrls(artifactScene, logId, artworkUrl, base),
      status: "read",
    };
  }
  try {
    const response = await fetch(url);
    if (response.ok) {
      const scene = resolveSceneTextureUrls(
        extractScene(await response.text()),
        logId,
        artworkUrl,
        base,
      );
      return { scene, status: "read" };
    }
    return { status: "unavailable" };
  } catch {
    return { status: "failed" };
  }
}

export async function readPlanArtifacts(base: string, logId: string) {
  const bundle = `${base}/${logId}`;
  const props = await readProps(`${bundle}/props.json`);
  const { artifactScene, scenePalette } = await readSceneArtifact(`${bundle}/scene.json`);
  const composition = await readComposition(
    `${bundle}/composition.tsx`,
    logId,
    props?.track?.artworkUrl ?? null,
    base,
    artifactScene,
  );
  return { composition, props, scenePalette };
}
