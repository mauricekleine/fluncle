import { contract } from "@fluncle/contracts/orpc";
import { describe, expect, it } from "vitest";
// oxlint-disable-next-line import/default
import routeTreeSource from "../../routeTree.gen.ts?raw";
import {
  matchRoute,
  orpcRoutePaths,
  pageRoutePaths,
  routePattern,
  workerRequestRoute,
} from "./sentry-route-name";

const RAW_ID = "zzRawIdentifier9137";

function routeFor(url: string): string | undefined {
  return workerRequestRoute(new Request(url));
}

function concretePath(pattern: string): string {
  return pattern
    .split("/")
    .map((part) => (part.startsWith("$") || part.startsWith("{") ? RAW_ID : part))
    .join("/");
}

describe("Worker request routes for Sentry segment names", () => {
  it("reads every page route and every oRPC operation", () => {
    expect(pageRoutePaths(routeTreeSource)).toContain("/track/$trackId");
    expect(pageRoutePaths(routeTreeSource).length).toBeGreaterThan(100);
    expect(orpcRoutePaths(contract)).toContain("/api/v1/admin/albums/{slug}/bio");
    expect(orpcRoutePaths(contract)).toHaveLength(Object.keys(contract).length);
  });

  it.each([
    ["https://www.fluncle.com/track/abc123", "/track/*"],
    ["https://www.fluncle.com/track/abc123/", "/track/*"],
    ["https://www.fluncle.com/", "/"],
    ["https://galaxy.fluncle.com/", "/galaxy"],
    ["https://www.fluncle.com/004.7.2I", "/*"],
    ["https://www.fluncle.com/admin", "/admin"],
    ["https://www.fluncle.com/docs/guides/api", "/docs/*"],
    ["https://www.fluncle.com/artist/some-artist/fresh.xml", "/artist/*/fresh.xml"],
    [
      "https://www.fluncle.com/api/v1/admin/catalogue/anchor/resolve",
      "/api/v1/admin/catalogue/anchor/resolve",
    ],
    ["https://www.fluncle.com/api/v1/admin/albums/some-album/bio", "/api/v1/admin/albums/*/bio"],
    ["https://www.fluncle.com/api/v1/og/004.7.2I", "/api/v1/og/*"],
    ["https://www.fluncle.com/no/such/route", undefined],
  ])("%s is named %s", (url, route) => {
    expect(routeFor(url)).toBe(route);
  });

  it("prefers a static segment over a parameter in the same position", () => {
    const patterns = ["/items/$id", "/items/new", "/items/$", "/items", "/$"].map(routePattern);

    expect(matchRoute("/items/new", patterns)).toBe("/items/new");
    expect(matchRoute("/items/42", patterns)).toBe("/items/*");
    expect(matchRoute("/items", patterns)).toBe("/items");
    expect(matchRoute("/items/42/photos", patterns)).toBe("/items/*");
    expect(matchRoute("/elsewhere/42", patterns)).toBe("/*");
  });

  it("names every route by its own pattern and never by the raw identifier", () => {
    const paths = [...orpcRoutePaths(contract), ...pageRoutePaths(routeTreeSource)];

    for (const path of paths) {
      const route = routeFor(`https://www.fluncle.com${concretePath(path)}`);

      expect(route, path).toBe(routePattern(path).route);
      expect(route, path).not.toContain(RAW_ID);
    }
  });
});
