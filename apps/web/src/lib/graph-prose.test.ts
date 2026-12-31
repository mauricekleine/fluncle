import { describe, expect, it } from "vitest";
import { galaxyIntroLine, graphSignatureLine } from "./graph-prose";

describe("graph-prose", () => {
  it("artist, label, and album carry NO signature line (the Three Areas Rule)", () => {
    for (const kind of ["artist", "label", "album"] as const) {
      expect(graphSignatureLine(kind, 0)).toBeUndefined();
      expect(graphSignatureLine(kind, 1)).toBeUndefined();
      expect(graphSignatureLine(kind, 16)).toBeUndefined();
      expect(graphSignatureLine(kind, 7)).toBeUndefined();
    }
  });

  it("the galaxy line survives — lore keeps its voice", () => {
    expect(graphSignatureLine("galaxy", 5)).toBe(galaxyIntroLine(5));
    expect(galaxyIntroLine(9)).toBe("9 findings that hit the same way, core of the galaxy first.");
    expect(galaxyIntroLine(1)).toBe(
      "One finding out here so far, and everything near it in sound.",
    );
  });

  it("says NOTHING about an empty galaxy (no apology, no filler)", () => {
    expect(galaxyIntroLine(0)).toBeUndefined();
    expect(graphSignatureLine("galaxy", 0)).toBeUndefined();
  });

  it("says '1 finding', never '1 findings'", () => {
    expect(galaxyIntroLine(1)).not.toContain("1 findings");
    expect(galaxyIntroLine(2)).toContain("2 findings");
  });

  it("never says imprint in the surviving line", () => {
    expect(`${galaxyIntroLine(1)} ${galaxyIntroLine(7)}`.toLowerCase()).not.toContain("imprint");
  });
});
