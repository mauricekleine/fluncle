import { describe, expect, it } from "vitest";
import { artistTitleLine } from "@/lib/log-prose";
import { trackBreadcrumbsJsonLd } from "@/lib/log-schema";
import { entityCrumbLabel, resolveCrumbs } from "./nav-breadcrumb";

describe("resolveCrumbs", () => {
  it("renders nothing on home (a single dead crumb is not a trail)", () => {
    expect(resolveCrumbs("/")).toEqual([]);
  });

  it("renders nothing for an unmapped segment rather than guessing", () => {
    expect(resolveCrumbs("/nope/whatever")).toEqual([]);
  });

  it("makes an index page its own unlinked tail", () => {
    expect(resolveCrumbs("/log")).toEqual([{ label: "Log" }]);
    expect(resolveCrumbs("/artists")).toEqual([{ label: "Artists" }]);

    expect(resolveCrumbs("/fresh")).toEqual([{ label: "Fresh" }]);
  });

  it("hangs a finding off /log with the coordinate as the tail", () => {
    expect(resolveCrumbs("/log/038.6.1J")).toEqual([
      { label: "Log", to: "/log" },
      { label: "038.6.1J" },
    ]);
  });

  it("routes the singular /artist/<slug> to the plural /artists hub", () => {
    expect(resolveCrumbs("/artist/nu-tone")).toEqual([
      { label: "Artists", to: "/artists" },
      { label: "Nu Tone" },
    ]);
  });

  it("prefers an explicit leaf label over the slug (Nu:Tone, not nu-tone)", () => {
    expect(resolveCrumbs("/artist/nu-tone", "Nu:Tone")).toEqual([
      { label: "Artists", to: "/artists" },
      { label: "Nu:Tone" },
    ]);
  });

  it("reads a numbered newsletter edition as #3", () => {
    expect(resolveCrumbs("/newsletter/3")).toEqual([
      { label: "Newsletter", to: "/newsletter" },
      { label: "#3" },
    ]);
  });

  it("leaves a sector number alone", () => {
    expect(resolveCrumbs("/logbook/038")).toEqual([
      { label: "Logbook", to: "/logbook" },
      { label: "038" },
    ]);
  });

  it("names the workbench doors (the crew-menu routes carry a trail too)", () => {
    expect(resolveCrumbs("/chat")).toEqual([{ label: "ChatDnB" }]);
    expect(resolveCrumbs("/recommendations")).toEqual([{ label: "Recommendations" }]);
  });

  it("reads an /account tab as the tail, re-linking the page crumb", () => {
    expect(resolveCrumbs("/account", undefined, "Saves")).toEqual([
      { label: "Your account", to: "/account" },
      { label: "Saves" },
    ]);
  });

  it("keeps the bare /account a single unlinked crumb (no tab, no tail)", () => {
    expect(resolveCrumbs("/account")).toEqual([{ label: "Your account" }]);
  });

  it("hangs a track off /tracks by its artist and title", () => {
    expect(resolveCrumbs("/track/mb_000036f1", "Sonic — fatal crash test")).toEqual([
      { label: "Tracks", to: "/tracks" },
      { label: "Sonic — fatal crash test" },
    ]);
  });

  it("links the hub alone when the leaf is an opaque key with no known name", () => {
    expect(resolveCrumbs("/track/mb_000036f1-26bb")).toEqual([{ label: "Tracks", to: "/tracks" }]);
    expect(resolveCrumbs("/identity/GBAYE0000001")).toEqual([
      { label: "Identity", to: "/identity" },
    ]);
  });

  it("names the reference pages", () => {
    expect(resolveCrumbs("/identity")).toEqual([{ label: "Identity" }]);
    expect(resolveCrumbs("/reach")).toEqual([{ label: "Reach" }]);
  });

  it("hangs a docs page off /docs", () => {
    expect(resolveCrumbs("/docs/cli")).toEqual([{ label: "Docs", to: "/docs" }, { label: "Cli" }]);
  });
});

describe("entityCrumbLabel", () => {
  it("names the leaf crumb from a found entity page, so the trail matches its JSON-LD", () => {
    expect(entityCrumbLabel({ name: "SGN:LTD", slug: "sgn-ltd", status: "found" })).toBe("SGN:LTD");
  });

  it("names a found track the way its own BreadcrumbList does", () => {
    const label = entityCrumbLabel({
      status: "found",
      track: { artists: [{ name: "Sonic" }, { name: "Silver" }], title: "Fatal Crash Test" },
    });
    const list = trackBreadcrumbsJsonLd(
      artistTitleLine({ artists: ["Sonic", "Silver"], title: "Fatal Crash Test" }),
    ).itemListElement as Array<{ name: string }>;

    expect(label).toBe("Sonic, Silver — Fatal Crash Test");
    expect(list.at(-1)?.name).toBe(label);
    expect(entityCrumbLabel({ status: "found", track: { title: "No artists" } })).toBeUndefined();
  });

  it("leaves a finding under its coordinate, whose loader data names artists as strings", () => {
    expect(
      entityCrumbLabel({ status: "found", track: { artists: ["Sonic"], title: "One" } }),
    ).toBeUndefined();
  });

  it("falls back to the slug for anything that is not a found, named entity", () => {
    expect(entityCrumbLabel(undefined)).toBeUndefined();
    expect(entityCrumbLabel({ status: "missing" })).toBeUndefined();
    expect(entityCrumbLabel({ canonicalSlug: "x", status: "redirect" })).toBeUndefined();
    expect(entityCrumbLabel({ entry: {}, status: "found" })).toBeUndefined();
    expect(entityCrumbLabel({ name: " ", status: "found" })).toBeUndefined();
  });
});
