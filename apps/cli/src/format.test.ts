import { describe, expect, test } from "bun:test";
import { foundDate, terminalSafe, trackDetailLines, trackRows, vehicleRows } from "./format";

describe("foundDate", () => {
  test("slices the ISO timestamp down to the Found date", () => {
    expect(foundDate("2026-06-06T13:59:09.922Z")).toBe("2026-06-06");
  });
});

describe("vehicleRows", () => {
  test("renders `<logId>  <date>  <vehicle>  ·  <register>` with a padded coordinate column", () => {
    const rows = vehicleRows([
      {
        addedAt: "2026-06-06T13:59:09.922Z",
        logId: "007.8.1B",
        register: "abstract",
        vehicle: "caustic membrane",
      },
      {
        addedAt: "2026-06-03T15:13:05.714Z",
        logId: "004.6.0K",
        register: "framed",
        vehicle: "billowing drape",
      },
    ]);

    expect(rows).toEqual([
      "007.8.1B  2026-06-06  caustic membrane  ·  abstract",
      "004.6.0K  2026-06-03  billowing drape  ·  framed",
    ]);
  });

  test("falls back to an em dash when a finding has no coordinate, vehicle, or register", () => {
    const rows = vehicleRows([{ addedAt: "2026-06-06T13:59:09.922Z" }]);

    expect(rows).toEqual(["—  2026-06-06  —  ·  —"]);
  });
});

describe("trackRows", () => {
  test("pads the coordinate column to the widest coordinate, dash included", () => {
    const rows = trackRows([
      { artists: ["Artist A", "Artist B"], logId: "007.8.1B", title: "One" },
      { artists: ["Artist C"], title: "Two" },
    ]);

    expect(rows).toEqual(["007.8.1B  Artist A, Artist B — One", "—         Artist C — Two"]);
  });

  test("drops a mixtape's own coordinate suffix and its artist, and nothing else", () => {
    const mixtape = { artists: ["Fluncle"], logId: "019.F.1A", type: "mixtape" as const };

    expect(
      trackRows([
        { ...mixtape, title: "Test Mixtape | 019.F.1A" },
        { ...mixtape, title: "Test Mixtape | 020.F.1A" },
        { ...mixtape, title: "Test Mixtape" },
      ]),
    ).toEqual([
      "019.F.1A  Test Mixtape",
      "019.F.1A  Test Mixtape | 020.F.1A",
      "019.F.1A  Test Mixtape",
    ]);
  });

  test("renders no rows for an empty list", () => {
    expect(trackRows([])).toEqual([]);
  });
});

describe("trackDetailLines", () => {
  const track = { artists: ["Artist A"], logId: "007.8.1B", title: "One" };

  test("joins duration and label on a second line", () => {
    expect(trackDetailLines({ ...track, durationMs: 245_000, label: "Test Label" })).toEqual([
      "007.8.1B  Artist A — One",
      "4:05  ·  Test Label",
    ]);
  });

  test("shows the duration alone when the track has no label", () => {
    expect(trackDetailLines({ ...track, durationMs: 60_000 })).toEqual([
      "007.8.1B  Artist A — One",
      "1:00",
    ]);
  });
});

describe("terminalSafe", () => {
  test("drops C0, DEL and C1 control characters and keeps newline and tab", () => {
    expect(terminalSafe("a\u001b[2Jb\u0007c\u007fd\u009be\rf\u0000g")).toBe("a[2Jbcdefg");
    expect(terminalSafe("line one\n\tline two")).toBe("line one\n\tline two");
  });

  test("leaves ordinary text, including non-Latin and emoji, untouched", () => {
    expect(terminalSafe("Röyksopp — Ｍｅｌｏｄｙ 🎧 ñ")).toBe("Röyksopp — Ｍｅｌｏｄｙ 🎧 ñ");
  });
});
