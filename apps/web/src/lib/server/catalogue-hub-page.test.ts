import { describe, expect, it, vi } from "vitest";
import { type HubOrder } from "../hub-order";
import { loadCatalogueHubPage } from "./catalogue-hub-page";
import { type CatalogueHubNumberedPage } from "./labels";

function readers(options: { pageCount?: number; recentReady?: boolean } = {}) {
  const hub: CatalogueHubNumberedPage<string> = {
    items: ["a", "b"],
    page: 1,
    pageCount: options.pageCount ?? 3,
    total: 2,
  };

  return {
    hasRecentActivity: vi.fn(async () => options.recentReady ?? true),
    hub,
    listPage: vi.fn(async (_page: number, _q: string | undefined, _order: HubOrder) => hub),
    listThisMonth: vi.fn(async () => ["fresh"]),
  };
}

describe("loadCatalogueHubPage", () => {
  it("defaults to page 1, most-ordered, with the this-month strip", async () => {
    const r = readers();

    expect(await loadCatalogueHubPage({}, r)).toEqual({
      hub: r.hub,
      order: "most",
      page: 1,
      q: undefined,
      recentReady: true,
      requestedOrder: "most",
      status: "found",
      thisMonth: ["fresh"],
    });
    expect(r.listPage).toHaveBeenCalledWith(1, undefined, "most");
    expect(r.listThisMonth).toHaveBeenCalledTimes(1);
  });

  it("falls back to most-ordered when recent is asked for before any recent activity", async () => {
    const r = readers({ recentReady: false });
    const result = await loadCatalogueHubPage({ order: "recent" }, r);

    expect(result).toMatchObject({
      order: "most",
      recentReady: false,
      requestedOrder: "recent",
      status: "found",
      thisMonth: ["fresh"],
    });
    expect(r.listPage).toHaveBeenCalledWith(1, undefined, "most");
  });

  it("honours recent order once there is recent activity, without the strip", async () => {
    const r = readers({ recentReady: true });
    const result = await loadCatalogueHubPage({ order: "recent" }, r);

    expect(result).toMatchObject({ order: "recent", requestedOrder: "recent", thisMonth: [] });
    expect(r.listPage).toHaveBeenCalledWith(1, undefined, "recent");
    expect(r.listThisMonth).not.toHaveBeenCalled();
  });

  it.each([
    ["a later page", { page: 2 }],
    ["a search", { q: "hospital" }],
    ["an empty search", { q: "" }],
  ])("leaves the this-month strip off for %s", async (_label, data) => {
    const r = readers();
    const result = await loadCatalogueHubPage(data, r);

    expect(result).toMatchObject({ status: "found", thisMonth: [] });
    expect(r.listThisMonth).not.toHaveBeenCalled();
  });

  it("passes the page and query through to the page reader", async () => {
    const r = readers();

    expect(await loadCatalogueHubPage({ page: 3, q: "dnb" }, r)).toMatchObject({
      page: 3,
      q: "dnb",
      status: "found",
    });
    expect(r.listPage).toHaveBeenCalledWith(3, "dnb", "most");
  });

  it("serves the last page and reports the page after it as missing", async () => {
    expect(await loadCatalogueHubPage({ page: 3 }, readers({ pageCount: 3 }))).toMatchObject({
      page: 3,
      status: "found",
    });
    expect(await loadCatalogueHubPage({ page: 4 }, readers({ pageCount: 3 }))).toEqual({
      status: "missing",
    });
  });
});
