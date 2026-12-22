import { SITEMAP_TRACK_SHARDS, type SitemapTrack } from "../sitemap";

type ServerHandlers<Ctx> = { GET: (ctx: Ctx) => Promise<Response> };

export type RenderedSitemap = {
  indexXml: string;
  shards: string[];
  xml: string;
};

export async function observeTrackPages(): Promise<void> {
  const { getDb } = await import("./db");
  const db = await getDb();

  await db.execute(`insert or ignore into search_page_versions (kind, subject_id, fingerprint, changed_at)
    select 'track', track_id, 'observed', '2026-06-01T00:00:00.000Z' from tracks`);
}

export async function collectTrackSitemapRows(): Promise<SitemapTrack[]> {
  const { collectSitemapBag } = await import("./sitemap-data");
  const bags = await Promise.all(
    Array.from({ length: SITEMAP_TRACK_SHARDS }, (_unused, index) =>
      collectSitemapBag("tracks", index + 1),
    ),
  );

  return bags.flatMap((bag) => bag.tracks);
}

export async function renderSitemap(): Promise<RenderedSitemap> {
  const index = await import("../../routes/sitemap[.]xml");
  const child = await import("../../routes/sitemap.$shard");
  const indexHandlers = index.Route.options.server?.handlers as ServerHandlers<unknown> | undefined;
  const childHandlers = child.Route.options.server?.handlers as
    | ServerHandlers<{ params: { shard: string } }>
    | undefined;

  if (!indexHandlers || !childHandlers) {
    throw new Error("the sitemap routes have no GET handler");
  }

  await observeTrackPages();
  const indexXml = await (await indexHandlers.GET({})).text();
  const shards = [...indexXml.matchAll(/\/sitemap\/([a-z]+-\d+\.xml)</g)].map(
    (match) => match[1] ?? "",
  );
  const bodies = await Promise.all(
    shards.map(async (shard) => (await childHandlers.GET({ params: { shard } })).text()),
  );

  return { indexXml, shards, xml: bodies.join("\n") };
}
