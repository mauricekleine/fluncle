import { liveSurfaces } from "@fluncle/registry";
import { describe, expect, it } from "vitest";
import { isMalformedEntityPagePath } from "./entity-page-path";

const ENTITY_ROUTE = /^\/(album|artist|label|track)\//;

const entityRoutes = liveSurfaces().flatMap((surface) =>
  surface.route !== undefined && ENTITY_ROUTE.test(surface.route) ? [surface.route] : [],
);

describe("isMalformedEntityPagePath", () => {
  it("covers at least the per-entity fresh feeds", () => {
    expect(entityRoutes).toEqual(
      expect.arrayContaining(["/artist/:slug/fresh.xml", "/label/:slug/fresh.xml"]),
    );
  });

  it.each(entityRoutes)("lets the registered surface %s through with a real slug", (route) => {
    const sample = route.startsWith("/track/") ? "mb_1234-abcd" : "4am-kru";

    expect(isMalformedEntityPagePath(route.replace(/:[A-Za-z]+/g, sample))).toBe(false);
  });

  it.each([
    "/artist/4am-kru/fresh.xml",
    "/label/hospital-records/fresh.xml",
    "/artist/4am-kru/fresh.xml/",
  ])("accepts the entity fresh feed %s", (path) => {
    expect(isMalformedEntityPagePath(path)).toBe(false);
  });

  it.each([
    "/artist/4am-kru.fresh.xml",
    "/artist/bad%2Fslug/fresh.xml",
    "/label/Bad-Slug/fresh.xml",
    "/artist//fresh.xml",
    "/album/some-album/fresh.xml",
    "/artist/4am-kru/other.xml",
  ])("rejects %s", (path) => {
    expect(isMalformedEntityPagePath(path)).toBe(true);
  });
});
