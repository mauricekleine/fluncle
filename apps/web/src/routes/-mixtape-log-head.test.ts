import { describe, expect, it } from "vitest";
import { Route as LogRoute } from "./log.$logId";

type HeadResult = {
  links?: Array<Record<string, unknown>>;
  meta?: Array<Record<string, unknown>>;
};

const longNote =
  "My first mixtape. Seventeen findings I couldn't stop rewinding, so I mixed them live on Twitch in one pass, all liquid. Put it on with the lights off, and I hope it gets an oof out of you too. Enjoy, cosmonauts.";

const legacyTitle = `${"Liquid rollers for the long drive home ".repeat(4).trim()} | 019.F.1A`;

function mixtapeHead(
  note?: string,
  title = "Fluncle Drum & Bass Mixtape #1 | 019.F.1A",
): HeadResult {
  return LogRoute.options.head?.({
    loaderData: {
      mixtape: {
        addedAt: "2026-06-18T21:00:00.000Z",
        artists: ["Fluncle"],
        externalUrls: {},
        logId: "019.F.1A",
        memberCount: 0,
        members: [],
        note,
        status: "published",
        title,
        type: "mixtape",
      },
      status: "found-mixtape",
    },
  } as never) as HeadResult;
}

function metaValue(head: HeadResult, key: string, value: string): unknown {
  return head.meta?.find((entry) => entry[key] === value)?.["content"];
}

describe("/log mixtape head", () => {
  it("names the coordinate once in the title, the oEmbed link, and the share titles", () => {
    const head = mixtapeHead(longNote);
    const title = head.meta?.find((entry) => "title" in entry)?.["title"];

    expect(title).toBe("019.F.1A · Fluncle Drum & Bass Mixtape #1 · Fluncle");
    expect(metaValue(head, "property", "og:title")).toBe(title);
    expect(metaValue(head, "name", "twitter:title")).toBe(title);
    expect(head.links?.find((link) => link["rel"] === "alternate")?.["title"]).toBe(
      "Fluncle Drum & Bass Mixtape #1 · Fluncle",
    );
  });

  it("describes the mixtape in the plain third person, never as its first-person note", () => {
    const head = mixtapeHead(longNote);
    const description = metaValue(head, "name", "description");

    expect(description).toBe(
      "019.F.1A is Fluncle's Log ID for Fluncle Drum & Bass Mixtape #1, a drum & bass mixtape.",
    );
    expect(metaValue(head, "property", "og:description")).toBe(description);
    expect(metaValue(head, "name", "twitter:description")).toBe(description);
  });

  it("dates the definitional line from recordedAt when the mixtape carries one", () => {
    const head = LogRoute.options.head?.({
      loaderData: {
        mixtape: {
          addedAt: "2026-06-18T21:00:00.000Z",
          artists: ["Fluncle"],
          externalUrls: {},
          logId: "019.F.1A",
          memberCount: 0,
          members: [],
          recordedAt: "2026-06-14T22:00:00.000Z",
          status: "published",
          title: "Fluncle Drum & Bass Mixtape #1 | 019.F.1A",
          type: "mixtape",
        },
        status: "found-mixtape",
      },
    } as never) as HeadResult;

    expect(metaValue(head, "name", "description")).toBe(
      "019.F.1A is Fluncle's Log ID for Fluncle Drum & Bass Mixtape #1, a drum & bass mixtape he recorded Jun 14, 2026.",
    );
  });

  it("falls back to the labelled line inside the search-snippet budget for a long legacy title", () => {
    const head = mixtapeHead(undefined, legacyTitle);
    const description = metaValue(head, "name", "description");

    expect(typeof description).toBe("string");
    expect((description as string).length).toBeLessThanOrEqual(160);
    expect(description).toMatch(/^Fluncle drum & bass mixtape: Liquid rollers/);
    expect(metaValue(head, "property", "og:description")).toBe(description);
    expect(metaValue(head, "name", "twitter:description")).toBe(description);
  });

  it("keeps a leading part of a long title with no spaces in the labelled fallback", () => {
    const head = mixtapeHead(undefined, `${"夜の流れ".repeat(35)} | 019.F.1A`);
    const description = metaValue(head, "name", "description") as string;

    expect(description.length).toBeLessThanOrEqual(160);
    expect(description.startsWith("Fluncle drum & bass mixtape: 夜の流れ夜の流れ")).toBe(true);
    expect(description.endsWith("…")).toBe(true);
    expect(metaValue(head, "property", "og:description")).toBe(description);
    expect(metaValue(head, "name", "twitter:description")).toBe(description);
  });
});
