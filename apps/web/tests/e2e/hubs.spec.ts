import { createClient } from "@libsql/client";
import { expect, test, type Page } from "@playwright/test";
import { blockExternalRequests } from "./browser";
import { routePreviews } from "./player";
import { LOCAL_DB_CONCURRENCY } from "../../src/lib/database-concurrency";
import { LIBSQL_URL } from "./stack";

async function hydrate(page: Page, path: string): Promise<void> {
  const response = await page.goto(path, { waitUntil: "networkidle" });

  expect(response?.status()).toBe(200);
  await expect(page.locator("html[data-discovery-listening]")).toBeAttached({ timeout: 30_000 });
}

function collectionJsonLdCount(page: Page): Promise<number> {
  return page
    .locator('script[type="application/ld+json"]')
    .evaluateAll(
      (scripts) =>
        scripts.filter(
          (script) => JSON.parse(script.textContent ?? "")["@type"] === "CollectionPage",
        ).length,
    );
}

const HUBS = [
  {
    lane: "Labels A to Z",
    monthList: "Labels with a record out this month",
    path: "/labels",
    slug: "driftwave-audio",
  },
  {
    lane: "Albums A to Z",
    monthList: "Records out this month",
    path: "/albums",
    slug: "signal-bloom",
  },
  {
    lane: "Artists A to Z",
    monthList: "Artists with a record out this month",
    path: "/artists",
    slug: "nova-kestrel",
  },
] as const;

test.describe("hubs — desktop", () => {
  test.use({ viewport: { height: 900, width: 1440 } });

  for (const hub of HUBS) {
    test(`${hub.path}: opens on Most tracks, and the switch reaches A–Z and its lane`, async ({
      page,
    }) => {
      await blockExternalRequests(page);
      await hydrate(page, hub.path);

      const order = page.getByRole("group", { name: "Order" });

      await expect(order.getByRole("button", { pressed: true })).toHaveText("Most tracks");
      await expect(page.getByRole("navigation", { name: hub.lane })).toHaveCount(0);
      await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        `https://www.fluncle.com${hub.path}`,
      );
      await expect.poll(() => collectionJsonLdCount(page)).toBe(1);

      await order.getByRole("button", { name: "A–Z" }).click();
      await expect(page).toHaveURL(new RegExp(`${hub.path}\\?order=az$`));
      await expect(page.getByRole("navigation", { name: hub.lane })).toBeVisible();
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
        "content",
        "noindex, follow",
      );
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        new RegExp(`${hub.path}$`),
      );

      await expect.poll(() => collectionJsonLdCount(page)).toBe(0);
      await expect(page.getByRole("region", { name: "This month" })).toHaveCount(0);

      const footer = page.locator("#content").getByRole("navigation", { name: "The archive" });

      await expect(footer.getByRole("link")).toHaveText([
        "Tracks",
        "Artists",
        "Albums",
        "Labels",
        "Fresh",
      ]);
      await expect(footer.locator('[aria-current="page"]')).toHaveCount(1);
    });
    test(`${hub.path}: the monthly strip appears on the unfiltered first page`, async ({
      page,
    }) => {
      const db = createClient({
        authToken: "e2e-local",
        concurrency: LOCAL_DB_CONCURRENCY,
        url: LIBSQL_URL,
      });
      const table = hub.path.slice(1);
      const date = await db.execute({
        args: [hub.slug],
        sql: `select latest_release_date from ${table} where slug = ?`,
      });
      const writeDate = (value: string | null) =>
        db.execute({
          args: [value, hub.slug],
          sql: `update ${table} set latest_release_date = ? where slug = ?`,
        });

      try {
        await writeDate(new Date().toISOString().slice(0, 10));
        await blockExternalRequests(page);
        await hydrate(page, `${hub.path}?page=1&order=most`);

        const strip = page.getByRole("region", { name: "This month" });

        await expect(strip.getByRole("list", { name: hub.monthList })).toHaveCount(1);
        await expect(strip.getByRole("link", { name: "All new releases" })).toHaveAttribute(
          "href",
          "/fresh",
        );

        await hydrate(page, `${hub.path}?order=recent`);
        await expect(strip).toHaveCount(0);

        await hydrate(page, `${hub.path}?q=${hub.slug.split("-")[0]}`);
        await expect(strip).toHaveCount(0);
        await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
          "content",
          "noindex, follow",
        );
        await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
          "href",
          `https://www.fluncle.com${hub.path}`,
        );
        await expect.poll(() => collectionJsonLdCount(page)).toBe(0);

        const missing = await page.request.get(`${hub.path}?page=999999`);

        expect(missing.status()).toBe(404);
      } finally {
        await writeDate((date.rows[0]?.["latest_release_date"] as string | null) ?? null);
        db.close();
      }
    });
  }

  test("/albums: unavailable Recent serves Most tracks with the requested sort's SEO policy", async ({
    page,
  }) => {
    const db = createClient({
      authToken: "e2e-local",
      concurrency: LOCAL_DB_CONCURRENCY,
      url: LIBSQL_URL,
    });
    const dates = await db.execute(
      "select id, latest_release_date from albums where latest_release_date is not null",
    );

    try {
      await db.execute("update albums set latest_release_date = null");
      await blockExternalRequests(page);
      await hydrate(page, "/albums?order=recent");

      await expect(
        page.getByRole("group", { name: "Order" }).getByRole("button", { pressed: true }),
      ).toHaveText("Most tracks");
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
        "content",
        "noindex, follow",
      );
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        "https://www.fluncle.com/albums",
      );
      await expect.poll(() => collectionJsonLdCount(page)).toBe(0);
    } finally {
      await db.batch(
        dates.rows.map((row) => ({
          args: [row["latest_release_date"] ?? null, row["id"] ?? null],
          sql: "update albums set latest_release_date = ? where id = ?",
        })),
        "write",
      );
      db.close();
    }
  });

  test("/albums: a deep unfiltered page keeps its canonical and JSON-LD", async ({ page }) => {
    const db = createClient({
      authToken: "e2e-local",
      concurrency: LOCAL_DB_CONCURRENCY,
      url: LIBSQL_URL,
    });

    try {
      await db.execute(`with recursive numbers(n) as (
          select 1 union all select n + 1 from numbers where n < 241
        )
        insert into albums (id, name, slug, renderable_track_count, latest_release_date, created_at, updated_at)
        select 'e2e-hub-depth-' || n, 'Hub depth ' || n, 'e2e-hub-depth-' || n, 3,
          date('now'), datetime('now'), datetime('now') from numbers`);

      await blockExternalRequests(page);
      await hydrate(page, "/albums?page=6");

      await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
        "content",
        "noindex, follow",
      );
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        "https://www.fluncle.com/albums?page=6",
      );
      await expect(page).toHaveTitle(/page 6/);
      await expect.poll(() => collectionJsonLdCount(page)).toBe(1);
      await expect(page.getByRole("region", { name: "This month" })).toHaveCount(0);
    } finally {
      await db.execute("delete from albums where id glob 'e2e-hub-depth-*'");
      db.close();
    }
  });

  test("a label tile plays its label: findings first, as one list in the player", async ({
    page,
  }) => {
    await blockExternalRequests(page);
    await routePreviews(page, { seconds: 30 });
    await hydrate(page, "/labels");

    const grid = page.getByRole("list", { name: "Labels" });
    const tile = grid.getByRole("listitem").first();
    const play = tile.getByRole("button", { name: /^Play / });

    await tile.hover();
    await play.click();

    const bar = page.getByRole("region", { name: "Player" });

    await expect(bar).toBeVisible();
    await expect(tile.getByRole("button", { name: /^Pause / })).toBeVisible();
    await expect(bar).toContainText(/1\/(?:[2-9]|\d{2,})/);
  });

  test("an album tile names its artist", async ({ page }) => {
    await blockExternalRequests(page);
    await hydrate(page, "/albums");

    await expect(
      page.getByRole("list", { name: "Albums" }).locator(".artist-grid-credit").first(),
    ).not.toBeEmpty();
  });

  test("/artists says what Compare sounds gives back before it is pressed", async ({ page }) => {
    await blockExternalRequests(page);
    await hydrate(page, "/artists");

    await expect(
      page.getByText("Pick two to six artists to see who sounds closest to them."),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Compare sounds" })).toBeVisible();
  });

  test("/artists Compare sounds keeps focus off itself on load and moves it only when toggled", async ({
    page,
  }) => {
    await blockExternalRequests(page);
    await hydrate(page, "/artists");

    const compare = page.getByRole("button", { name: "Compare sounds" });

    await expect(compare).not.toBeFocused();

    await compare.click();
    await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();

    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Compare sounds" })).toBeFocused();
  });
});

test.describe("hubs — phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { height: 844, width: 390 } });

  test("a tile's play control is always shown and thumb-sized", async ({ page }) => {
    await blockExternalRequests(page);
    await hydrate(page, "/albums");

    const play = page.getByRole("list", { name: "Albums" }).getByRole("button", { name: /^Play / });

    await expect(play.first()).toBeVisible();

    const box = await play.first().boundingBox();

    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  });
});
