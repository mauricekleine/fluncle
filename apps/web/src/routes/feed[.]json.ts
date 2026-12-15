import { createFileRoute } from "@tanstack/react-router";
import { siteUrl } from "../lib/fluncle-links";
import { listSyndicationFeedItems } from "../lib/server/syndication-feed";

const coverUrl = `${siteUrl}/fluncle-cover.png`;
const faviconUrl = `${siteUrl}/favicon.png`;

export const Route = createFileRoute("/feed.json")({
  server: {
    handlers: {
      GET: async () => {
        const items = (await listSyndicationFeedItems()).map((entry) => {
          const contentText = [entry.title, entry.note, entry.spotifyUrl]
            .filter(Boolean)
            .join("\n\n");

          const item: {
            content_text: string;
            date_published: string;
            id: string;
            image?: string;
            tags?: string[];
            title: string;
            url: string;
          } = {
            content_text: contentText,
            date_published: new Date(entry.addedAt).toISOString(),

            id: entry.link,
            title: entry.title,
            url: entry.link,
          };
          if (entry.imageUrl) {
            item.image = entry.imageUrl;
          }
          if (entry.itemType === "mixtape") {
            item.tags = ["mixtape"];
          }
          return item;
        });

        const feed = {
          description: "Drum & bass bangers from another dimension.",
          favicon: faviconUrl,
          feed_url: "https://www.fluncle.com/feed.json",
          home_page_url: "https://www.fluncle.com",
          icon: coverUrl,
          items,
          title: "Fluncle's Findings",
          version: "https://jsonfeed.org/version/1.1",
        };

        return new Response(JSON.stringify(feed), {
          headers: {
            "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
            "Content-Type": "application/feed+json; charset=utf-8",
          },
        });
      },
    },
  },
});
