import { describe, expect, it } from "vitest";
import { siteUrl } from "./fluncle-links";
import {
  buildSitemapIndexXml,
  buildSitemapShardXml,
  EMPTY_SITEMAP_ROW_BAGS,
  parseShard,
  shardCount,
  SITEMAP_KINDS,
  shardPath,
  type SitemapBags,
  sitemapIndexStatsFromBags,
  sitemapPagesFromBags,
  type SitemapRowBags,
  SITEMAP_MAX_URLS,
  SITEMAP_TRACK_SHARDS,
} from "./sitemap";

function bags(overrides: Partial<SitemapRowBags> & { mixOpen?: boolean } = {}): SitemapBags {
  const rows: SitemapRowBags = { ...EMPTY_SITEMAP_ROW_BAGS, ...overrides };

  return { ...rows, pages: sitemapPagesFromBags(rows, overrides.mixOpen ?? false) };
}

const EMPTY_SITEMAP_BAGS = bags();

function indexXml(source: SitemapBags): string {
  return buildSitemapIndexXml(sitemapIndexStatsFromBags(source));
}

function allSitemapLocs(source: SitemapBags): string[] {
  return SITEMAP_KINDS.flatMap((kind) =>
    Array.from({ length: shardCount(kind, source) }, (_unused, page) =>
      buildSitemapShardXml(kind, page + 1, source),
    )
      .filter((xml): xml is string => Boolean(xml))
      .flatMap((xml) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1] ?? "")),
  );
}

const LOGS = [
  { lastmod: "2026-06-10T14:57:38.786Z", logId: "011.6.8K" },
  { lastmod: "2026-06-03T10:00:00.000Z", logId: "004.7.2I" },
];

describe("the sitemap index", () => {
  it("carries no <url> of its own — only <sitemap> children", () => {
    const xml = indexXml(bags({ logs: LOGS }));

    expect(xml).toContain("<sitemapindex");
    expect(xml).not.toContain("<url>");
    expect(xml).not.toContain("<urlset");
  });

  it("lists the hubs child and the findings child", () => {
    const xml = indexXml(bags({ logs: LOGS }));

    expect(xml).toContain(`<loc>${siteUrl}/sitemap/pages-1.xml</loc>`);
    expect(xml).toContain(`<loc>${siteUrl}/sitemap/findings-1.xml</loc>`);
  });

  it("omits a child for a kind with nothing in it", () => {
    const xml = indexXml(bags({ logs: LOGS }));

    for (const empty of [
      "artists-1.xml",
      "labels-1.xml",
      "albums-1.xml",
      "galaxies-1.xml",
      "logbook-1.xml",
      "docs-1.xml",
    ]) {
      expect(xml).not.toContain(empty);
    }

    expect(xml).not.toContain("graph-");
  });

  it("lists a child per NON-EMPTY entity type, each on its own line", () => {
    const xml = indexXml(
      bags({
        albums: [{ lastmod: "2026-05-01T00:00:00.000Z", slug: "wormhole" }],
        artists: [{ lastmod: "2026-06-01T00:00:00.000Z", slug: "dimension" }],
        docs: [{ path: "/docs/cli" }],
        galaxies: [{ slug: "deep-roller" }],
        labels: [{ lastmod: "2026-04-01T00:00:00.000Z", slug: "medschool" }],
        logbook: [{ lastmod: "2026-07-04T02:11:00.000Z", sector: "036" }],
        logs: LOGS,
      }),
    );

    for (const child of [
      "pages-1.xml",
      "findings-1.xml",
      "artists-1.xml",
      "labels-1.xml",
      "albums-1.xml",
      "galaxies-1.xml",
      "logbook-1.xml",
      "docs-1.xml",
    ]) {
      expect(xml).toContain(`<loc>${siteUrl}/sitemap/${child}</loc>`);
    }
  });

  it("dates each entity-type child from its own freshest member", () => {
    const xml = indexXml(
      bags({
        artists: [
          { lastmod: "2026-06-01T00:00:00.000Z", slug: "dimension" },
          { lastmod: "2026-06-20T00:00:00.000Z", slug: "calibre" },
        ],
        labels: [{ lastmod: "2026-04-01T00:00:00.000Z", slug: "medschool" }],
      }),
    );

    expect(xml.slice(xml.indexOf("artists-1.xml"), xml.indexOf("labels-1.xml"))).toContain(
      "<lastmod>2026-06-20T00:00:00.000Z</lastmod>",
    );
    expect(xml.slice(xml.indexOf("labels-1.xml"))).toContain(
      "<lastmod>2026-04-01T00:00:00.000Z</lastmod>",
    );
  });

  it("dates track, galaxy and docs children from their own freshest entry", () => {
    const source = bags({
      docs: [{ lastmod: "2026-06-12T00:00:00.000Z", path: "/docs/cli" }],
      galaxies: [{ lastmod: "2026-06-11T00:00:00.000Z", slug: "deep-roller" }],
      tracks: [{ lastmod: "2026-06-10T00:00:00.000Z", trackId: "track-1" }],
    });
    const xml = indexXml(source);

    for (const [kind, lastmod] of [
      ["tracks", "2026-06-10T00:00:00.000Z"],
      ["galaxies", "2026-06-11T00:00:00.000Z"],
      ["docs", "2026-06-12T00:00:00.000Z"],
    ] as const) {
      const entry = xml.slice(xml.indexOf(`${kind}-1.xml`)).split("</sitemap>")[0];

      expect(entry).toContain(`<lastmod>${lastmod}</lastmod>`);
      expect(buildSitemapShardXml(kind, 1, source)).toContain(`<lastmod>${lastmod}</lastmod>`);
    }
  });

  it("always lists the hubs child, even on an empty archive", () => {
    expect(indexXml(EMPTY_SITEMAP_BAGS)).toContain("pages-1.xml");
  });

  it("dates each child from its own freshest entry, never a build stamp", () => {
    const xml = indexXml(bags({ logs: LOGS }));

    expect(xml.slice(xml.indexOf("findings-1.xml"))).toContain(
      "<lastmod>2026-06-10T14:57:38.786Z</lastmod>",
    );
  });

  it("grows a SECOND child rather than breaching Google's 50,000-URL limit", () => {
    const many = Array.from({ length: SITEMAP_MAX_URLS + 1 }, (_unused, index) => ({
      lastmod: "2026-06-10T14:57:38.786Z",
      logId: `0${index}.6.8K`,
    }));
    const xml = indexXml(bags({ logs: many }));

    expect(shardCount("findings", bags({ logs: many }))).toBe(2);
    expect(xml).toContain("findings-1.xml");
    expect(xml).toContain("findings-2.xml");
  });
});

describe("a child sitemap", () => {
  it("puts the static hubs in `pages` without paged query URLs", () => {
    const xml = buildSitemapShardXml("pages", 1, bags({ logs: LOGS })) ?? "";

    for (const hub of [
      "/",
      "/findings",
      "/log",
      "/logbook",
      "/mixtapes",
      "/newsletter",
      "/artists",
      "/labels",
      "/albums",
      "/fresh",
      "/tracks",
      "/search",
    ]) {
      expect(xml).toContain(`<loc>${siteUrl}${hub}</loc>`);
    }

    expect(xml).not.toContain("?page=");
    expect(xml).not.toContain("?sort=");
    expect(xml).not.toContain("?upcomingPage=");

    expect(xml).toContain(`<loc>${siteUrl}/about</loc>`);
    expect(xml).toContain(`<loc>${siteUrl}/privacy</loc>`);
    expect(xml).toContain(`<loc>${siteUrl}/terms</loc>`);
    expect(xml).toContain(`<loc>${siteUrl}/radio</loc>`);

    expect(xml).not.toContain(`<loc>${siteUrl}/galaxy</loc>`);

    expect(xml).toContain(`<loc>${siteUrl}/docs</loc>`);
    expect(xml).toContain(`<loc>${siteUrl}/reach</loc>`);
    expect(xml).toContain(`<loc>${siteUrl}/status</loc>`);

    expect(xml).toContain(`<loc>${siteUrl}/identity</loc>`);

    expect(xml).not.toContain(`<loc>${siteUrl}/mix</loc>`);
    expect(xml.match(/<loc>/g)).toHaveLength(20);
  });

  it("puts one <loc> per /log page in `findings`, and nothing else", () => {
    const xml = buildSitemapShardXml("findings", 1, bags({ logs: LOGS })) ?? "";

    expect(xml).toContain(`<loc>${siteUrl}/log/011.6.8K</loc>`);
    expect(xml).toContain(`<loc>${siteUrl}/log/004.7.2I</loc>`);
    expect(xml.match(/<loc>/g)).toHaveLength(2);
  });

  it("uses the per-finding lastmod, never a build stamp", () => {
    const xml = buildSitemapShardXml("findings", 1, bags({ logs: LOGS })) ?? "";

    expect(xml.slice(xml.indexOf("004.7.2I"))).toContain(
      "<lastmod>2026-06-03T10:00:00.000Z</lastmod>",
    );
  });

  it("gives the hubs the newest finding's lastmod", () => {
    const xml = buildSitemapShardXml("pages", 1, bags({ logs: LOGS })) ?? "";

    expect(xml.slice(0, xml.indexOf("/log<"))).toContain(
      "<lastmod>2026-06-10T14:57:38.786Z</lastmod>",
    );
  });

  it("omits lastmod entirely when there is nothing honest to say", () => {
    expect(buildSitemapShardXml("pages", 1, EMPTY_SITEMAP_BAGS)).not.toContain("<lastmod>");
  });

  it("puts artists in their OWN child, and nothing else in it", () => {
    const graphBags = bags({
      albums: [{ slug: "wormhole" }],
      artists: [{ imageLoc: "https://img/dimension.jpg", slug: "dimension" }],
      galaxies: [{ slug: "deep-roller" }],
      labels: [{ slug: "medschool" }],
    });
    const xml = buildSitemapShardXml("artists", 1, graphBags) ?? "";

    expect(xml).toContain(`<loc>${siteUrl}/artist/dimension</loc>`);
    expect(xml).toContain("<image:loc>https://img/dimension.jpg</image:loc>");

    expect(xml).not.toContain("/label/");
    expect(xml).not.toContain("/album/");
    expect(xml).not.toContain("/galaxies/");
    expect(xml.match(/<loc>/g)).toHaveLength(1);
  });

  it("puts labels, albums and galaxies each in their own child", () => {
    const graphBags = bags({
      albums: [{ slug: "wormhole" }],
      artists: [{ slug: "dimension" }],
      galaxies: [{ slug: "deep-roller" }],
      labels: [{ slug: "medschool" }],
    });

    expect(buildSitemapShardXml("labels", 1, graphBags)).toContain(
      `<loc>${siteUrl}/label/medschool</loc>`,
    );
    expect(buildSitemapShardXml("albums", 1, graphBags)).toContain(
      `<loc>${siteUrl}/album/wormhole</loc>`,
    );
    expect(buildSitemapShardXml("galaxies", 1, graphBags)).toContain(
      `<loc>${siteUrl}/galaxies/deep-roller</loc>`,
    );

    for (const kind of ["labels", "albums", "galaxies"] as const) {
      expect(buildSitemapShardXml(kind, 1, graphBags)?.match(/<loc>/g)).toHaveLength(1);
    }
  });

  it("lists the /galaxies hub only once the map is named", () => {
    const dark = buildSitemapShardXml("pages", 1, EMPTY_SITEMAP_BAGS) ?? "";
    const lit =
      buildSitemapShardXml("pages", 1, bags({ galaxies: [{ slug: "deep-roller" }] })) ?? "";

    expect(dark).not.toContain(`<loc>${siteUrl}/galaxies</loc>`);
    expect(lit).toContain(`<loc>${siteUrl}/galaxies</loc>`);
  });

  it("lists the /mix hub only while its self-lifting gate is open", () => {
    const closed = buildSitemapShardXml("pages", 1, EMPTY_SITEMAP_BAGS) ?? "";

    const open = buildSitemapShardXml("pages", 1, bags({ mixOpen: true })) ?? "";

    expect(closed).not.toContain(`<loc>${siteUrl}/mix</loc>`);
    expect(open).toContain(`<loc>${siteUrl}/mix</loc>`);
  });

  it("always lists the console pages (docs, reach, status), gate or no gate", () => {
    const xml = buildSitemapShardXml("pages", 1, EMPTY_SITEMAP_BAGS) ?? "";

    expect(xml).toContain(`<loc>${siteUrl}/docs</loc>`);
    expect(xml).toContain(`<loc>${siteUrl}/reach</loc>`);
    expect(xml).toContain(`<loc>${siteUrl}/status</loc>`);
  });

  it("puts each developer-doc page and its content date in the docs child", () => {
    const xml =
      buildSitemapShardXml(
        "docs",
        1,
        bags({
          docs: [
            { lastmod: "2026-06-01T00:00:00.000Z", path: "/docs/cli" },
            { lastmod: "2026-06-02T00:00:00.000Z", path: "/docs/mcp" },
          ],
        }),
      ) ?? "";

    expect(xml).toContain(`<loc>${siteUrl}/docs/cli</loc>`);
    expect(xml).toContain(`<loc>${siteUrl}/docs/mcp</loc>`);

    expect(xml).toContain("<lastmod>2026-06-01T00:00:00.000Z</lastmod>");
    expect(xml).toContain("<lastmod>2026-06-02T00:00:00.000Z</lastmod>");
  });

  it("keeps the /docs hub in `pages` and out of `docs` — one <loc>, one child", () => {
    const source = bags({ docs: [{ path: "/docs/cli" }] });

    expect(buildSitemapShardXml("pages", 1, source)).toContain(`<loc>${siteUrl}/docs</loc>`);
    expect(buildSitemapShardXml("docs", 1, source)).not.toContain(`<loc>${siteUrl}/docs</loc>`);
  });

  it("puts one <loc> per authored sector-day in `logbook`", () => {
    const xml =
      buildSitemapShardXml(
        "logbook",
        1,
        bags({ logbook: [{ lastmod: "2026-07-04T02:11:00.000Z", sector: "036" }] }),
      ) ?? "";

    expect(xml).toContain(`<loc>${siteUrl}/logbook/036</loc>`);
    expect(xml).toContain("<lastmod>2026-07-04T02:11:00.000Z</lastmod>");
  });

  it("declares the image + video namespaces on the urlset", () => {
    const xml = buildSitemapShardXml("findings", 1, bags({ logs: LOGS })) ?? "";

    expect(xml).toContain('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"');
    expect(xml).toContain('xmlns:video="http://www.google.com/schemas/sitemap-video/1.1"');
  });

  it("emits an <image:image> cover per finding that carries one", () => {
    const xml =
      buildSitemapShardXml(
        "findings",
        1,
        bags({
          logs: [
            {
              imageLoc: "https://i.scdn.co/image/abc",
              lastmod: "2026-06-10T14:57:38.786Z",
              logId: "011.6.8K",
            },
          ],
        }),
      ) ?? "";

    expect(xml).toContain("<image:image>");
    expect(xml).toContain("<image:loc>https://i.scdn.co/image/abc</image:loc>");
  });

  it("emits a <video:video> block in Google's required field order", () => {
    const xml =
      buildSitemapShardXml(
        "findings",
        1,
        bags({
          logs: [
            {
              lastmod: "2026-06-10T14:57:38.786Z",
              logId: "011.6.8K",
              video: {
                contentLoc: "https://media.fluncle.com/011.6.8K/footage.mp4",
                description: "A roller.",
                thumbnailLoc: "https://media.fluncle.com/011.6.8K/cover.jpg",
                title: "Dimension — Wormhole",
              },
            },
          ],
        }),
      ) ?? "";

    expect(xml.indexOf("<video:thumbnail_loc>")).toBeLessThan(xml.indexOf("<video:title>"));
    expect(xml.indexOf("<video:title>")).toBeLessThan(xml.indexOf("<video:description>"));
    expect(xml.indexOf("<video:description>")).toBeLessThan(xml.indexOf("<video:content_loc>"));
  });

  it("XML-escapes the video title and description", () => {
    const xml =
      buildSitemapShardXml(
        "findings",
        1,
        bags({
          logs: [
            {
              lastmod: "2026-06-10T14:57:38.786Z",
              logId: "011.6.8K",
              video: {
                contentLoc: "https://media.fluncle.com/011.6.8K/footage.mp4",
                description: "A <banger> & a half",
                thumbnailLoc: "https://media.fluncle.com/011.6.8K/cover.jpg",
                title: "Culture Shock & Sub Focus",
              },
            },
          ],
        }),
      ) ?? "";

    expect(xml).toContain("<video:title>Culture Shock &amp; Sub Focus</video:title>");
    expect(xml).toContain("<video:description>A &lt;banger&gt; &amp; a half</video:description>");
    expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
  });

  it("omits image + video for a plain page (a mixtape with no set video)", () => {
    const xml =
      buildSitemapShardXml(
        "findings",
        1,
        bags({ logs: [{ lastmod: "2026-06-10T14:57:38.786Z", logId: "019.F.1A" }] }),
      ) ?? "";

    expect(xml).not.toContain("<image:image>");
    expect(xml).not.toContain("<video:video>");
  });

  it("links track images to the versioned master without sending crawlers through the thumbnail Worker", () => {
    const imageLoc = "https://www.fluncle.com/artwork/640/albums/wormhole.jpg?v=1782950400000";
    const xml = buildSitemapShardXml(
      "tracks",
      1,
      bags({ tracks: [{ imageLoc, trackId: "track-1" }] }),
    );

    expect(xml).toContain(
      "<image:loc>https://found.fluncle.com/albums/wormhole.jpg?v=1782950400000</image:loc>",
    );
    expect(xml).not.toContain("/artwork/");
  });

  it("lists every track shard and answers an empty one with an empty urlset", () => {
    expect(indexXml(EMPTY_SITEMAP_BAGS).match(/\/sitemap\/tracks-\d+\.xml/g)).toEqual(
      Array.from({ length: SITEMAP_TRACK_SHARDS }, (_unused, index) =>
        shardPath("tracks", index + 1),
      ),
    );
    expect(buildSitemapShardXml("tracks", SITEMAP_TRACK_SHARDS, EMPTY_SITEMAP_BAGS)).toContain(
      "</urlset>",
    );
    expect(
      buildSitemapShardXml("tracks", SITEMAP_TRACK_SHARDS + 1, EMPTY_SITEMAP_BAGS),
    ).toBeUndefined();
  });

  it("404s (undefined) a page past the end rather than serving an empty urlset", () => {
    expect(buildSitemapShardXml("findings", 2, bags({ logs: LOGS }))).toBeUndefined();
    expect(buildSitemapShardXml("logbook", 1, EMPTY_SITEMAP_BAGS)).toBeUndefined();
  });

  it("caps a child at SITEMAP_MAX_URLS and spills the rest into the next", () => {
    const many = Array.from({ length: SITEMAP_MAX_URLS + 3 }, (_unused, index) => ({
      lastmod: "2026-06-10T14:57:38.786Z",
      logId: `0${index}.6.8K`,
    }));

    expect(buildSitemapShardXml("findings", 1, bags({ logs: many }))?.match(/<loc>/g)).toHaveLength(
      SITEMAP_MAX_URLS,
    );
    expect(buildSitemapShardXml("findings", 2, bags({ logs: many }))?.match(/<loc>/g)).toHaveLength(
      3,
    );
  });

  it("slices an in-memory entity bag at SITEMAP_MAX_URLS", () => {
    const manyGalaxies = Array.from({ length: SITEMAP_MAX_URLS + 2 }, (_unused, index) => ({
      slug: `galaxy-${index}`,
    }));
    const galaxyBags = bags({ galaxies: manyGalaxies });

    expect(shardCount("galaxies", galaxyBags)).toBe(2);
    expect(buildSitemapShardXml("galaxies", 1, galaxyBags)?.match(/<loc>/g)).toHaveLength(
      SITEMAP_MAX_URLS,
    );
    expect(buildSitemapShardXml("galaxies", 2, galaxyBags)?.match(/<loc>/g)).toHaveLength(2);
    expect(buildSitemapShardXml("galaxies", 3, galaxyBags)).toBeUndefined();
    const index = indexXml(galaxyBags);
    expect(index).toContain("galaxies-1.xml");
    expect(index).toContain("galaxies-2.xml");
  });
});

describe("shard paths", () => {
  it("round-trips a path through parseShard", () => {
    expect(shardPath("findings", 2)).toBe("/sitemap/findings-2.xml");
    expect(parseShard("findings-2.xml")).toEqual({ kind: "findings", page: 2 });
  });

  it("rejects anything that is not a known kind + a 1-indexed page", () => {
    expect(parseShard("nonsense-1.xml")).toBeUndefined();
    expect(parseShard("findings.xml")).toBeUndefined();
    expect(parseShard("findings-0.xml")).toBeUndefined();
    expect(parseShard("findings-x.xml")).toBeUndefined();
    expect(parseShard("findings-1")).toBeUndefined();
    expect(parseShard("../../etc/passwd")).toBeUndefined();
  });
});

describe("the URL set is preserved across the split", () => {
  const FULL = bags({
    albums: [{ slug: "wormhole" }],
    artists: [{ slug: "dimension" }],
    galaxies: [{ slug: "deep-roller" }],
    labels: [{ slug: "medschool" }],
    logbook: [{ lastmod: "2026-07-04T02:11:00.000Z", sector: "036" }],
    logs: LOGS,
    mixOpen: true,
  });

  it("emits exactly the union of static hubs + findings + every graph entity + logbook", () => {
    const expected = new Set([
      `${siteUrl}/`,
      `${siteUrl}/findings`,
      `${siteUrl}/log`,
      `${siteUrl}/logbook`,
      `${siteUrl}/mixtapes`,
      `${siteUrl}/newsletter`,
      `${siteUrl}/artists`,
      `${siteUrl}/labels`,
      `${siteUrl}/albums`,
      `${siteUrl}/fresh`,
      `${siteUrl}/tracks`,
      `${siteUrl}/search`,
      `${siteUrl}/about`,
      `${siteUrl}/privacy`,
      `${siteUrl}/terms`,
      `${siteUrl}/radio`,
      `${siteUrl}/docs`,
      `${siteUrl}/reach`,
      `${siteUrl}/status`,
      `${siteUrl}/identity`,
      `${siteUrl}/mix`,
      `${siteUrl}/galaxies`,

      `${siteUrl}/log/011.6.8K`,
      `${siteUrl}/log/004.7.2I`,

      `${siteUrl}/artist/dimension`,
      `${siteUrl}/label/medschool`,
      `${siteUrl}/album/wormhole`,
      `${siteUrl}/galaxies/deep-roller`,

      `${siteUrl}/logbook/036`,
    ]);

    const locs = allSitemapLocs(FULL);

    expect(locs).toHaveLength(expected.size);
    expect(new Set(locs)).toEqual(expected);
  });

  it("keeps every graph entity's <loc> across the per-entity children", () => {
    const graphLocs = (["artists", "labels", "albums", "galaxies"] as const).flatMap((kind) => {
      const xml = buildSitemapShardXml(kind, 1, FULL) ?? "";

      return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1] ?? "");
    });

    expect(new Set(graphLocs)).toEqual(
      new Set([
        `${siteUrl}/artist/dimension`,
        `${siteUrl}/label/medschool`,
        `${siteUrl}/album/wormhole`,
        `${siteUrl}/galaxies/deep-roller`,
      ]),
    );
  });
});
