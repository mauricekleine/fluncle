import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  imageTransformFallbackScript,
  MANAGED_FALLBACK_ATTRIBUTE,
} from "./image-transform-fallback";
import { labelLogoUrl } from "./media";

type Listener = (event: { target: unknown }) => void;

function runShippedScript(runs = 1): {
  capture: boolean;
  fire: (target: unknown) => void;
  listeners: number;
} {
  const listeners: Listener[] = [];
  let capture = false;
  const fakeDocument = {
    addEventListener: (_type: string, handler: Listener, useCapture: boolean) => {
      listeners.push(handler);
      capture = useCapture;
    },
  };

  for (let run = 0; run < runs; run += 1) {
    runInNewContext(imageTransformFallbackScript, { document: fakeDocument });
  }

  return {
    capture,
    fire: (target) => {
      for (const listener of listeners) {
        listener({ target });
      }
    },
    listeners: listeners.length,
  };
}

function fakeImage(src: string, currentSrc = src) {
  const attributes = new Set(["srcset", "sizes"]);

  return {
    attributes,
    currentSrc,
    hasAttribute: (name: string) => attributes.has(name),
    removeAttribute: (name: string) => attributes.delete(name),
    src,
    tagName: "IMG",
  };
}

describe("image transform fallback script", () => {
  const logo = labelLogoUrl("labels/a-tech.jpg", "2026-11-21T08:00:00.000Z", "small");
  const source = `https://found.fluncle.com/labels/a-tech.jpg?v=${Date.parse("2026-11-21T08:00:00.000Z")}`;

  it("listens in the capture phase, since image errors do not bubble", () => {
    expect(runShippedScript().capture).toBe(true);
  });

  it("swaps a failed thumbnail for its owned source and drops the srcset", () => {
    const { fire } = runShippedScript();
    const image = fakeImage(logo ?? "");

    fire(image);

    expect(source).toMatch(/^https:\/\/found\.fluncle\.com\/labels\/a-tech\.jpg\?v=\d+$/);
    expect(image.src).toBe(source);
    expect([...image.attributes]).toEqual([]);
  });

  it("falls back from the srcset candidate the browser picked", () => {
    const { fire } = runShippedScript();
    const candidate = "https://www.fluncle.com/artwork/300/labels/other.jpg?v=42";
    const image = fakeImage(logo ?? "", candidate);

    fire(image);

    expect(image.src).toBe("https://found.fluncle.com/labels/other.jpg?v=42");
  });

  it("leaves images that are not artwork thumbnails alone, so a failed source cannot loop", () => {
    const { fire } = runShippedScript();
    const image = fakeImage(source);

    fire(image);

    expect(image.src).toBe(source);
    expect([...image.attributes]).toEqual(["srcset", "sizes"]);
  });

  it("leaves images that manage their own fallback to their component", () => {
    const { fire } = runShippedScript();
    const image = fakeImage(logo ?? "");
    image.attributes.add(MANAGED_FALLBACK_ATTRIBUTE);

    fire(image);

    expect(image.src).toBe(logo);
  });

  it("registers one listener per document however often the head re-injects it", () => {
    expect(runShippedScript(3).listeners).toBe(1);
  });

  it("ignores errors from elements other than images", () => {
    const { fire } = runShippedScript();
    const video = { ...fakeImage(logo ?? ""), tagName: "VIDEO" };

    fire(video);
    fire(null);

    expect(video.src).toBe(logo);
  });
});
