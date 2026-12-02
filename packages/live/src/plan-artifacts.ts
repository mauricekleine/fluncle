import { type PlanEntry } from "./contract.ts";
import { extractScene, resolveSceneTextureUrls, type Scene } from "./glass/scene-extract.ts";

type ArtifactProps = {
  palette?: PlanEntry["palette"];
  seed?: number;
  track?: {
    title?: string;
    artists?: string[];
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

async function readScenePalette(url: string): Promise<string[] | undefined> {
  try {
    const response = await fetch(url);
    if (response.ok) {
      const scene = (await response.json()) as { palette?: string[] };
      if (Array.isArray(scene.palette) && scene.palette.length >= 4) {
        return scene.palette;
      }
    }
  } catch {}
}

async function readComposition(
  url: string,
  logId: string,
  artworkUrl: string | null,
  base: string,
): Promise<ArtifactComposition> {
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
  const scenePalette = await readScenePalette(`${bundle}/scene.json`);
  const composition = await readComposition(
    `${bundle}/composition.tsx`,
    logId,
    props?.track?.artworkUrl ?? null,
    base,
  );
  return { composition, props, scenePalette };
}
