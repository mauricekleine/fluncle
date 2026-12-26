import { describe, expect, it } from "vitest";
import { type SavedFinding } from "./shared";
import { filterSavedFindings, SAVES_POWER_SCALE, sortSavedFindings } from "./saves-filter";

function finding(over: Partial<SavedFinding> & { title: string }): SavedFinding {
  return {
    artists: over.artists ?? ["Nobody"],
    imageUrl: over.imageUrl,
    logId: over.logId ?? "0001",
    note: over.note,
    previewable: over.previewable ?? true,
    savedAt: over.savedAt ?? "2026-01-01T00:00:00.000Z",
    title: over.title,
    trackId: over.trackId ?? over.title,
  };
}

const list: SavedFinding[] = [
  finding({ artists: ["Netsky"], savedAt: "2026-03-01T00:00:00.000Z", title: "Come Alive" }),
  finding({
    artists: ["Nu:Tone", "Logistics"],
    savedAt: "2026-01-01T00:00:00.000Z",
    title: "Balaclava",
  }),
  finding({ artists: ["Alix Perez"], savedAt: "2026-02-01T00:00:00.000Z", title: "Forsaken" }),
];

describe("filterSavedFindings", () => {
  it("returns the list untouched (same reference) for a blank query", () => {
    expect(filterSavedFindings(list, "")).toBe(list);
    expect(filterSavedFindings(list, "   ")).toBe(list);
  });

  it("matches on the title, case-insensitively", () => {
    expect(filterSavedFindings(list, "alive").map((f) => f.title)).toEqual(["Come Alive"]);
    expect(filterSavedFindings(list, "FORSAKEN").map((f) => f.title)).toEqual(["Forsaken"]);
  });

  it("matches on any artist name", () => {
    expect(filterSavedFindings(list, "logistics").map((f) => f.title)).toEqual(["Balaclava"]);
    expect(filterSavedFindings(list, "nu:tone").map((f) => f.title)).toEqual(["Balaclava"]);
  });

  it("returns nothing when neither artist nor title matches", () => {
    expect(filterSavedFindings(list, "zzz nothing")).toEqual([]);
  });
});

describe("sortSavedFindings", () => {
  it("returns the server order untouched for 'saved' (same reference)", () => {
    expect(sortSavedFindings(list, "saved")).toBe(list);
  });

  it("sorts A→Z by title for 'title', case-insensitively, without mutating the input", () => {
    const sorted = sortSavedFindings(list, "title");

    expect(sorted.map((f) => f.title)).toEqual(["Balaclava", "Come Alive", "Forsaken"]);

    expect(list.map((f) => f.title)).toEqual(["Come Alive", "Balaclava", "Forsaken"]);
  });

  it("keeps the original saves in server order when titles differ only by case or accents", () => {
    const accented = finding({ title: "Écho" });
    const lower = finding({ title: "echo" });
    const upper = finding({ title: "ECHO" });
    const alive = finding({ title: "Alive" });

    const sorted = sortSavedFindings([accented, lower, alive, upper], "title");

    expect(sorted[0]).toBe(alive);
    expect(sorted[1]).toBe(accented);
    expect(sorted[2]).toBe(lower);
    expect(sorted[3]).toBe(upper);
  });
});

describe("SAVES_POWER_SCALE", () => {
  it("is the ~40-finding threshold the brief calls for", () => {
    expect(SAVES_POWER_SCALE).toBe(40);
  });
});
