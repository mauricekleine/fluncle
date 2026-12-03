import { describe, expect, test } from "bun:test";

import {
  missingBundleFiles,
  PUBLISH_REQUIRED_ARTIFACTS,
  RERENDER_ADVISORY_ARTIFACTS,
  RERENDER_REQUIRED_ARTIFACTS,
  VIDEO_ARTIFACT_IDS,
  VIDEO_ARTIFACTS,
  type VideoArtifactId,
} from "./video-bundle";

describe("the video bundle file protocol", () => {
  test("VIDEO_ARTIFACT_IDS lists every artifact exactly once", () => {
    expect(new Set(VIDEO_ARTIFACT_IDS).size).toBe(VIDEO_ARTIFACT_IDS.length);
    const ids: string[] = [...VIDEO_ARTIFACT_IDS];

    expect(ids.sort()).toEqual(Object.keys(VIDEO_ARTIFACTS).sort());
  });

  test("every upload field and bundle file name belongs to one artifact only", () => {
    const artifacts = Object.values(VIDEO_ARTIFACTS);

    expect(new Set(artifacts.map((artifact) => artifact.field)).size).toBe(artifacts.length);
    expect(new Set(artifacts.map((artifact) => artifact.name)).size).toBe(artifacts.length);
  });

  test("a rerender's required and advisory sets never overlap", () => {
    const required = new Set<VideoArtifactId>(RERENDER_REQUIRED_ARTIFACTS);

    expect(RERENDER_ADVISORY_ARTIFACTS.filter((id) => required.has(id))).toEqual([]);
  });

  test("publishing needs both footage cuts plus everything a rerender needs", () => {
    expect(PUBLISH_REQUIRED_ARTIFACTS).toContain("footage");
    expect(PUBLISH_REQUIRED_ARTIFACTS).toContain("footageSocial");

    for (const id of RERENDER_REQUIRED_ARTIFACTS) {
      expect(PUBLISH_REQUIRED_ARTIFACTS).toContain(id);
    }
  });
});

describe("missingBundleFiles", () => {
  test("names the absent files in the order they were required", () => {
    const present = new Set<VideoArtifactId>(["footageSocial", "render"]);

    expect(missingBundleFiles(PUBLISH_REQUIRED_ARTIFACTS, (id) => present.has(id))).toEqual([
      "footage.mp4",
      "composition.tsx",
      "props.json",
    ]);
  });

  test("returns nothing when every required file is present", () => {
    expect(missingBundleFiles(RERENDER_REQUIRED_ARTIFACTS, () => true)).toEqual([]);
  });

  test("reports bundle file names, not artifact ids or upload fields", () => {
    expect(missingBundleFiles(["footageLandscapeSocial", "plateBackground"], () => false)).toEqual([
      "footage.landscape.social.mp4",
      "plate.background.png",
    ]);
  });
});
