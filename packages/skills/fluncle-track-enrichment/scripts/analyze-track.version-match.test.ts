import { describe, expect, test } from "bun:test";

import { titleMatches, versionMatches } from "./analyze-track.ts";

const REMIX = "In And Out Of Phase - Calyx & TeeBee Remix";

describe("versionMatches (enrichment preview gate)", () => {
  test("a remix finding rejects the original (won't analyze the wrong recording)", () => {
    expect(versionMatches(REMIX, "In And Out Of Phase")).toBe(false);
    expect(versionMatches(REMIX, "In And Out Of Phase - Original Mix")).toBe(false);
  });

  test("a remix finding rejects a different remix", () => {
    expect(versionMatches(REMIX, "In And Out Of Phase - Noisia Remix")).toBe(false);
  });

  test("a remix finding accepts its own remix (dash + bracket)", () => {
    expect(versionMatches(REMIX, "In And Out Of Phase - Calyx & TeeBee Remix")).toBe(true);
    expect(versionMatches(REMIX, "In And Out Of Phase (Calyx & TeeBee Remix)")).toBe(true);
  });

  test("an original finding rejects a third-party remix but accepts the original", () => {
    expect(versionMatches("In And Out Of Phase", REMIX)).toBe(false);
    expect(versionMatches("In And Out Of Phase", "In And Out Of Phase")).toBe(true);
    expect(versionMatches("The Nine", "The Nine - Radio Edit")).toBe(true);
  });

  test("multi-bracket titles inspect all brackets and recognize rmx", () => {
    const finding = "Signal (feat. Vocalist) (Calibre Remix)";
    expect(versionMatches(finding, "Signal (feat. Vocalist) (Noisia Remix)")).toBe(false);
    expect(versionMatches(finding, "Signal (Calibre RMX)")).toBe(true);
  });

  test("remix credits stay scoped to the candidate remix group rather than pooling descriptors", () => {
    expect(versionMatches("Signal (Calibre Remix)", "Signal (Noisia Remix) [Calibre Edit]")).toBe(
      false,
    );
    expect(versionMatches("Signal (Calibre Remix)", "Signal - Noisia Remix [Calibre Edit]")).toBe(
      false,
    );
    expect(
      versionMatches(
        "Signal (Calibre & High Contrast Remix)",
        "Signal (Calibre Remix) [High Contrast Rework]",
      ),
    ).toBe(false);
    expect(versionMatches("Signal (Calibre Remix) [Radio Edit]", "Signal (Calibre Remix)")).toBe(
      true,
    );
  });

  test("preserves remixer credit following a bare Remix marker", () => {
    expect(versionMatches("Signal - Remix (Calibre)", "Signal - Remix (Noisia)")).toBe(false);
    expect(versionMatches("Signal - Remix (Calibre)", "Signal - Remix (Calibre)")).toBe(true);
    expect(versionMatches("Signal - Remix (Calibre)", "Signal (Calibre Remix)")).toBe(true);
    expect(versionMatches("Signal (Calibre Remix)", "Signal - Remix (Calibre)")).toBe(true);
    expect(versionMatches("Signal - Remix (Calibre) [Radio Edit]", "Signal (Calibre Remix)")).toBe(
      true,
    );
    expect(versionMatches("Signal (Calibre Remix)", "Signal - Remix (Noisia) [Calibre Edit]")).toBe(
      false,
    );
    expect(versionMatches("Signal - Remix (Calibre) [Explicit]", "Signal (Calibre Remix)")).toBe(
      true,
    );
    expect(versionMatches("Signal - Remix (Noisia) [Explicit]", "Signal (Calibre Remix)")).toBe(
      false,
    );
  });

  test("keeps the remixer credit when a feature annotation precedes it after a bare Remix marker", () => {
    const finding = "Signal - Remix (feat. Vocalist) (Calibre)";
    expect(versionMatches(finding, "Signal (Noisia Remix)")).toBe(false);
    expect(versionMatches(finding, "Signal - Remix (feat. Vocalist) (Noisia)")).toBe(false);
    expect(versionMatches(finding, "Signal (Calibre Remix)")).toBe(true);
    expect(versionMatches(finding, "Signal - Remix (feat. Vocalist) (Calibre)")).toBe(true);
    expect(
      versionMatches(
        "Signal - Remix (feat. Vocalist) (Calibre) [Explicit]",
        "Signal (Calibre Remix)",
      ),
    ).toBe(true);
  });

  test("titleMatches rejects unrelated tracks by the same artist", () => {
    expect(titleMatches("Quadra", "Quadra (Original Mix)")).toBe(true);
    expect(titleMatches("In And Out Of Phase", "In And Out Of Phase - Calyx & TeeBee Remix")).toBe(
      true,
    );
    expect(titleMatches("Quadra", "Completely Different Track")).toBe(false);
  });
});
