import { createFileRoute } from "@tanstack/react-router";
import { escapeXml } from "../lib/feed-xml";
import { siteUrl } from "../lib/fluncle-links";
import { listSyndicationFeedItems } from "../lib/server/syndication-feed";

const coverUrl = `${siteUrl}/fluncle-cover.png`;
const faviconUrl = `${siteUrl}/favicon.png`;

export const Route = createFileRoute("/atom.xml")({
  server: {
    handlers: {
      GET: async () => {
        const items = await listSyndicationFeedItems();
        const newestDate = items[0]?.addedAt;
        const entries = items.map((item) => {
          const summary = item.note ? `${item.title}\n\n${item.note}` : item.title;
          const updated = new Date(item.addedAt).toISOString();

          const contentHtml = [
            `<p>${escapeXml(item.title)}</p>`,
            item.note ? `<p>${escapeXml(item.note)}</p>` : "",
            item.imageUrl
              ? `<p><img src="${escapeXml(item.imageUrl)}" alt="${escapeXml(item.title)}"/></p>`
              : "",
            item.spotifyUrl
              ? `<p><a href="${escapeXml(item.spotifyUrl)}">Listen on Spotify</a></p>`
              : "",
          ].join("");

          return `<entry>
  <title>${escapeXml(item.title)}</title>
  <link rel="alternate" href="${escapeXml(item.link)}"/>
  <id>${escapeXml(`urn:fluncle:${item.trackId}`)}</id>
  <updated>${updated}</updated>
  ${item.itemType === "mixtape" ? '<category term="mixtape"/>' : ""}
  <summary>${escapeXml(summary)}</summary>
  <content type="html">${escapeXml(contentHtml)}</content>
</entry>`;
        });

        const updated = newestDate ? new Date(newestDate).toISOString() : new Date(0).toISOString();
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Fluncle's Findings</title>
  <subtitle>Drum &amp; bass bangers from another dimension.</subtitle>
  <id>https://www.fluncle.com/</id>
  <link rel="self" href="https://www.fluncle.com/atom.xml"/>
  <link rel="alternate" href="https://www.fluncle.com"/>
  <author>
    <name>Fluncle</name>
  </author>
  <logo>${escapeXml(coverUrl)}</logo>
  <icon>${escapeXml(faviconUrl)}</icon>
  <updated>${updated}</updated>
${entries.join("\n")}
</feed>`;

        return new Response(xml, {
          headers: {
            "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
            "Content-Type": "application/atom+xml; charset=utf-8",
          },
        });
      },
    },
  },
});
