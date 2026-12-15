import { createFileRoute } from "@tanstack/react-router";
import { escapeXml } from "../lib/feed-xml";
import { siteUrl } from "../lib/fluncle-links";
import { listSyndicationFeedItems } from "../lib/server/syndication-feed";

const coverUrl = `${siteUrl}/fluncle-cover.png`;

export const Route = createFileRoute("/rss.xml")({
  server: {
    handlers: {
      GET: async () => {
        const items = await listSyndicationFeedItems();
        const newestDate = items[0]?.addedAt;
        const entries = items.map((item) => {
          const description = [item.title, item.note, item.spotifyUrl].filter(Boolean).join("\n\n");

          return `<item>
  <title>${escapeXml(item.title)}</title>
  <link>${escapeXml(item.link)}</link>
  <guid isPermaLink="false">${escapeXml(item.trackId)}</guid>
  <pubDate>${new Date(item.addedAt).toUTCString()}</pubDate>
  ${item.itemType === "mixtape" ? '<category domain="https://www.fluncle.com/ns/object-type">mixtape</category>' : ""}
  ${item.imageUrl ? `<media:content url="${escapeXml(item.imageUrl)}" medium="image"/>` : ""}
  <description>${escapeXml(description)}</description>
</item>`;
        });
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
<channel>
  <title>Fluncle's Findings</title>
  <link>https://www.fluncle.com</link>
  <description>Drum &amp; bass bangers from another dimension.</description>
  <image>
    <url>${escapeXml(coverUrl)}</url>
    <title>Fluncle's Findings</title>
    <link>https://www.fluncle.com</link>
  </image>
  ${newestDate ? `<lastBuildDate>${new Date(newestDate).toUTCString()}</lastBuildDate>` : ""}
${entries.join("\n")}
</channel>
</rss>`;

        return new Response(xml, {
          headers: {
            "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
            "Content-Type": "application/rss+xml; charset=utf-8",
          },
        });
      },
    },
  },
});
