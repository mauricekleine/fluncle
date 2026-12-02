export const VIDEO_ARTIFACTS = {
  composition: {
    contentType: "text/plain; charset=utf-8",
    field: "composition",
    name: "composition.tsx",
  },
  cover: { contentType: "image/jpeg", field: "cover", name: "cover.jpg" },
  footage: { contentType: "video/mp4", field: "footage", name: "footage.mp4" },
  footageLandscape: {
    contentType: "video/mp4",
    field: "footage-landscape",
    name: "footage.landscape.mp4",
  },
  footageLandscapeSocial: {
    contentType: "video/mp4",
    field: "footage-landscape-social",
    name: "footage.landscape.social.mp4",
  },
  footageNotext: { contentType: "video/mp4", field: "footage-notext", name: "footage.notext.mp4" },
  footageSocial: { contentType: "video/mp4", field: "footage-social", name: "footage.social.mp4" },
  intent: { contentType: "application/json; charset=utf-8", field: "intent", name: "intent.json" },
  metrics: {
    contentType: "application/json; charset=utf-8",
    field: "metrics",
    name: "metrics.json",
  },
  note: { contentType: "text/plain; charset=utf-8", field: "note", name: "note.txt" },
  plate: { contentType: "image/png", field: "plate", name: "plate.png" },
  plateBackground: {
    contentType: "image/png",
    field: "plate-background",
    name: "plate.background.png",
  },
  poster: { contentType: "image/jpeg", field: "poster", name: "poster.jpg" },
  props: { contentType: "application/json; charset=utf-8", field: "props", name: "props.json" },
  render: { contentType: "application/json; charset=utf-8", field: "render", name: "render.json" },
  scene: { contentType: "application/json; charset=utf-8", field: "scene", name: "scene.json" },
} as const;

export type VideoArtifactId = keyof typeof VIDEO_ARTIFACTS;
export type VideoArtifact = (typeof VIDEO_ARTIFACTS)[VideoArtifactId];

export const VIDEO_ARTIFACT_IDS = [
  "footage",
  "footageSocial",
  "footageNotext",
  "footageLandscape",
  "footageLandscapeSocial",
  "poster",
  "cover",
  "plate",
  "plateBackground",
  "note",
  "composition",
  "props",
  "render",
  "intent",
  "metrics",
  "scene",
] as const satisfies readonly VideoArtifactId[];

export const RERENDER_REQUIRED_ARTIFACTS = ["composition", "props", "render"] as const;
export const RERENDER_ADVISORY_ARTIFACTS = ["intent", "metrics", "scene"] as const;

export const PUBLISH_REQUIRED_ARTIFACTS = [
  "footage",
  "footageSocial",
  ...RERENDER_REQUIRED_ARTIFACTS,
] as const;

export function missingBundleFiles(
  required: readonly VideoArtifactId[],
  hasArtifact: (id: VideoArtifactId) => boolean,
): string[] {
  return required.filter((id) => !hasArtifact(id)).map((id) => VIDEO_ARTIFACTS[id].name);
}
