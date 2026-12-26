import { type Client } from "@libsql/client";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ db: undefined as Client | undefined }));

vi.mock("./db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db")>();

  return { ...actual, getDb: async () => holder.db };
});

import { createIntegrationDb } from "./integration-db";
import { type SocialReferralsResult } from "./demand";
import { type PostAnalyticsResult, type SocialPostMetrics } from "./postiz";
import {
  recordSocialMetrics,
  selectSnapshotTargets,
  type SnapshotCandidate,
  SNAPSHOT_BUDGET,
} from "./social-metrics";
import { type YouTubeVideoMetrics } from "./youtube";

const NOW = new Date("2026-07-20T22:15:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

let db: Client;

const NO_REFERRALS: SocialReferralsResult = {
  arrivals: [],
  configured: false,
  total: 0,
  window: { end: "2026-07-20", start: "2026-06-20" },
};

const metrics = (over: Partial<SocialPostMetrics> = {}): SocialPostMetrics => ({
  averageViewPercentage: null,
  comments: null,
  impressions: null,
  likes: null,
  saves: null,
  shares: null,
  views: null,
  watchTimeSeconds: null,
  ...over,
});

async function seedPost(input: {
  externalId: string;
  platform?: "tiktok" | "youtube";
  publishedAt?: null | string;
  status?: string;
  trackId: string;
}): Promise<void> {
  await db.execute({
    args: [
      crypto.randomUUID(),
      input.trackId,
      input.platform ?? "youtube",
      input.status ?? "published",
      input.externalId,
      input.publishedAt === undefined ? NOW.toISOString() : input.publishedAt,
      "2026-07-01T00:00:00.000Z",
      "2026-07-01T00:00:00.000Z",
    ],
    sql: `insert into social_posts (id, track_id, platform, status, external_id, published_at, created_at, updated_at)
          values (?, ?, ?, ?, ?, ?, ?, ?)`,
  });
}

async function metricsRowCount(externalId: string): Promise<number> {
  const result = await db.execute({
    args: [externalId],
    sql: `select count(*) as n from social_metrics where external_id = ?`,
  });

  return Number(result.rows[0]?.n ?? 0);
}

beforeEach(async () => {
  db = await createIntegrationDb();
  holder.db = db;
  process.env.POSTIZ_API_KEY = "test-key";
});

afterEach(() => {
  holder.db = undefined;
  delete process.env.POSTIZ_API_KEY;
  vi.restoreAllMocks();
});

describe("selectSnapshotTargets (the deterministic budget)", () => {
  const candidate = (over: Partial<SnapshotCandidate>): SnapshotCandidate => ({
    externalId: "x",
    lastSnapshotAt: null,
    platform: "youtube",
    publishedAt: NOW.toISOString(),
    trackId: "t",
    ...over,
  });

  it("takes every recent post first, newest first", () => {
    const posts = [
      candidate({
        externalId: "old",
        publishedAt: new Date(NOW.getTime() - 5 * DAY).toISOString(),
      }),
      candidate({
        externalId: "new",
        publishedAt: new Date(NOW.getTime() - 1 * DAY).toISOString(),
      }),
    ];

    const chosen = selectSnapshotTargets(posts, NOW.getTime());

    expect(chosen.map((p) => p.externalId)).toEqual(["new", "old"]);
  });

  it("caps at the budget", () => {
    const posts = Array.from({ length: SNAPSHOT_BUDGET + 10 }, (_, i) =>
      candidate({
        externalId: `p${i}`,
        publishedAt: new Date(NOW.getTime() - i * 60_000).toISOString(),
      }),
    );

    expect(selectSnapshotTargets(posts, NOW.getTime())).toHaveLength(SNAPSHOT_BUDGET);
  });

  it("fills leftover budget with the least-recently-snapshotted older tail (never-snapshotted wins)", () => {
    const old = (id: string, lastSnapshotAt: null | string) =>
      candidate({
        externalId: id,
        lastSnapshotAt,
        publishedAt: new Date(NOW.getTime() - 30 * DAY).toISOString(),
      });

    const posts = [
      old("snapshotted-recently", "2026-07-19T00:00:00.000Z"),
      old("never", null),
      old("snapshotted-long-ago", "2026-07-01T00:00:00.000Z"),
    ];

    const chosen = selectSnapshotTargets(posts, NOW.getTime(), 2);

    expect(chosen.map((p) => p.externalId)).toEqual(["never", "snapshotted-long-ago"]);
  });
});

describe("recordSocialMetrics", () => {
  const analyticsFrom = (byId: Record<string, PostAnalyticsResult>) => (postId: string) =>
    Promise.resolve(byId[postId] ?? ({ kind: "missing" } as PostAnalyticsResult));

  it("appends one row per published post and maps its metrics; a same-day re-run appends nothing", async () => {
    await seedPost({ externalId: "yt-1", platform: "youtube", trackId: "track-1" });

    const fetchAnalytics = analyticsFrom({
      "yt-1": { kind: "metrics", metrics: metrics({ likes: 55, views: 1500 }) },
    });

    const first = await recordSocialMetrics({
      fetchAnalytics,
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(first.configured).toBe(true);
    expect(first.eligible).toBe(1);
    expect(first.polled).toBe(1);
    expect(first.inserted).toBe(1);
    expect(await metricsRowCount("yt-1")).toBe(1);

    const row = (
      await db.execute({
        args: ["yt-1"],
        sql: `select * from social_metrics where external_id = ?`,
      })
    ).rows[0] as Record<string, unknown>;
    expect(Number(row.views)).toBe(1500);
    expect(Number(row.likes)).toBe(55);
    expect(row.comments).toBeNull();
    expect(row.captured_day).toBe("2026-07-20");
    expect(row.source).toBe("postiz");

    const second = await recordSocialMetrics({
      fetchAnalytics,
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(second.inserted).toBe(0);
    expect(await metricsRowCount("yt-1")).toBe(1);
  });

  it("appends a fresh row on a later day (append-only, so velocity is measurable)", async () => {
    await seedPost({ externalId: "yt-1", trackId: "track-1" });

    const day1 = await recordSocialMetrics({
      fetchAnalytics: analyticsFrom({
        "yt-1": { kind: "metrics", metrics: metrics({ views: 1000 }) },
      }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(day1.inserted).toBe(1);

    const day2 = await recordSocialMetrics({
      fetchAnalytics: analyticsFrom({
        "yt-1": { kind: "metrics", metrics: metrics({ views: 1400 }) },
      }),
      now: new Date(NOW.getTime() + DAY),
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(day2.inserted).toBe(1);
    expect(await metricsRowCount("yt-1")).toBe(2);
  });

  it("skips a MISSING post and an ERRORING post without aborting the batch", async () => {
    await seedPost({ externalId: "ok", trackId: "t-ok" });
    await seedPost({ externalId: "missing", platform: "tiktok", trackId: "t-missing" });
    await seedPost({ externalId: "boom", trackId: "t-boom" });

    const summary = await recordSocialMetrics({
      fetchAnalytics: (postId) => {
        if (postId === "ok") {
          return Promise.resolve({ kind: "metrics", metrics: metrics({ views: 10 }) });
        }

        if (postId === "missing") {
          return Promise.resolve({ kind: "missing" });
        }

        return Promise.reject(new Error("postiz 502"));
      },
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.polled).toBe(3);
    expect(summary.inserted).toBe(1);
    expect(summary.missing).toBe(1);
    expect(summary.failed).toBe(1);
    expect(await metricsRowCount("ok")).toBe(1);
    expect(await metricsRowCount("missing")).toBe(0);
    expect(await metricsRowCount("boom")).toBe(0);
  });

  it("ignores draft posts and posts with no external id (only published + Postiz-id rows are eligible)", async () => {
    await seedPost({ externalId: "published", trackId: "t-pub" });
    await seedPost({
      externalId: "draft-1",
      platform: "tiktok",
      status: "draft",
      trackId: "t-draft",
    });

    const summary = await recordSocialMetrics({
      fetchAnalytics: () => Promise.resolve({ kind: "metrics", metrics: metrics({ views: 1 }) }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.eligible).toBe(1);
    expect(summary.inserted).toBe(1);
  });

  it("is a clean no-op on the Postiz half with no key, but still carries the referrals block", async () => {
    delete process.env.POSTIZ_API_KEY;
    await seedPost({ externalId: "yt-1", trackId: "track-1" });

    const referrals: SocialReferralsResult = {
      arrivals: [{ pageviews: 42, platform: "tiktok" }],
      configured: true,
      total: 42,
      window: { end: "2026-07-20", start: "2026-06-20" },
    };

    let analyticsCalls = 0;
    const summary = await recordSocialMetrics({
      fetchAnalytics: () => {
        analyticsCalls += 1;

        return Promise.resolve({ kind: "metrics", metrics: metrics() });
      },
      now: NOW,
      readReferrers: () => Promise.resolve(referrals),
    });

    expect(summary.configured).toBe(false);
    expect(summary.polled).toBe(0);
    expect(summary.inserted).toBe(0);
    expect(analyticsCalls).toBe(0);
    expect(await metricsRowCount("yt-1")).toBe(0);
    expect(summary.referrals.total).toBe(42);
    expect(summary.referrals.arrivals).toEqual([{ pageviews: 42, platform: "tiktok" }]);
    expect(summary.tiktok).toEqual({
      configured: false,
      failed: 0,
      fetched: null,
      inserted: null,
      matched: null,
      skipped: null,
    });
    expect(summary.youtube).toEqual({
      configured: false,
      failed: 0,
      fetched: null,
      inserted: null,
      matched: null,
      skipped: null,
    });
  });
});

async function seedTikTokPost(input: { trackId: string; videoId: string }): Promise<void> {
  await db.execute({
    args: [
      crypto.randomUUID(),
      input.trackId,
      "tiktok",
      "published",
      `https://www.tiktok.com/@fluncle/video/${input.videoId}`,
      NOW.toISOString(),
      "2026-07-01T00:00:00.000Z",
      "2026-07-01T00:00:00.000Z",
    ],
    sql: `insert into social_posts (id, track_id, platform, status, url, published_at, created_at, updated_at)
          values (?, ?, ?, ?, ?, ?, ?, ?)`,
  });
}

async function tiktokRowCount(externalId: string): Promise<number> {
  const result = await db.execute({
    args: [externalId],
    sql: `select count(*) as n from social_metrics where external_id = ? and source = 'tiktok_display'`,
  });

  return Number(result.rows[0]?.n ?? 0);
}

describe("recordSocialMetrics — the TikTok Display-API half", () => {
  it("matches each video to its post by native id and appends a tiktok_display snapshot; a same-day re-run appends nothing", async () => {
    await seedTikTokPost({ trackId: "track-1", videoId: "999111" });

    const collectTikTokVideos = () =>
      Promise.resolve([{ comments: 4, id: "999111", likes: 30, shares: 2, views: 900 }]);

    const first = await recordSocialMetrics({
      collectTikTokVideos,
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(first.tiktok).toEqual({
      configured: true,
      failed: 0,
      fetched: 1,
      inserted: 1,
      matched: 1,
      skipped: 0,
    });
    expect(await tiktokRowCount("999111")).toBe(1);

    const row = (
      await db.execute({
        args: ["999111"],
        sql: `select * from social_metrics where external_id = ? and source = 'tiktok_display'`,
      })
    ).rows[0] as Record<string, unknown>;
    expect(row.source).toBe("tiktok_display");
    expect(row.platform).toBe("tiktok");
    expect(row.track_id).toBe("track-1");
    expect(Number(row.views)).toBe(900);
    expect(Number(row.likes)).toBe(30);
    expect(Number(row.shares)).toBe(2);
    expect(row.impressions).toBeNull();

    const second = await recordSocialMetrics({
      collectTikTokVideos,
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(second.tiktok.inserted).toBe(0);
    expect(await tiktokRowCount("999111")).toBe(1);
  });

  it("coexists with the Postiz snapshot of the SAME post (source disambiguates the key)", async () => {
    await db.execute({
      args: [
        crypto.randomUUID(),
        "track-x",
        "tiktok",
        "published",
        "postiz-id",
        "https://www.tiktok.com/@fluncle/video/555",
        NOW.toISOString(),
        "2026-07-01T00:00:00.000Z",
        "2026-07-01T00:00:00.000Z",
      ],
      sql: `insert into social_posts (id, track_id, platform, status, external_id, url, published_at, created_at, updated_at)
            values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    });

    const summary = await recordSocialMetrics({
      collectTikTokVideos: () =>
        Promise.resolve([{ comments: null, id: "555", likes: 9, shares: null, views: 80 }]),
      fetchAnalytics: () =>
        Promise.resolve({ kind: "metrics", metrics: metrics({ likes: 7, views: 70 }) }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.inserted).toBe(1);
    expect(summary.tiktok.inserted).toBe(1);
    expect(await metricsRowCount("postiz-id")).toBe(1);
    expect(await tiktokRowCount("555")).toBe(1);
  });

  it("counts a video with no matching post as skipped (never inserts)", async () => {
    const summary = await recordSocialMetrics({
      collectTikTokVideos: () =>
        Promise.resolve([{ comments: null, id: "orphan", likes: 1, shares: null, views: 1 }]),
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.tiktok).toEqual({
      configured: true,
      failed: 0,
      fetched: 1,
      inserted: 0,
      matched: 0,
      skipped: 1,
    });
    expect(await tiktokRowCount("orphan")).toBe(0);
  });

  it("is a clean no-op when TikTok is unconnected (collector returns null)", async () => {
    await seedTikTokPost({ trackId: "track-1", videoId: "999111" });

    const summary = await recordSocialMetrics({
      collectTikTokVideos: () => Promise.resolve(null),
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.tiktok.configured).toBe(false);
    expect(summary.tiktok.failed).toBe(0);
    expect(summary.tiktok.fetched).toBeNull();
    expect(await tiktokRowCount("999111")).toBe(0);
  });

  it("runs the TikTok half even with no Postiz key (independent source)", async () => {
    delete process.env.POSTIZ_API_KEY;
    await seedTikTokPost({ trackId: "track-1", videoId: "42" });

    const summary = await recordSocialMetrics({
      collectTikTokVideos: () =>
        Promise.resolve([{ comments: null, id: "42", likes: 2, shares: null, views: 5 }]),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.configured).toBe(false);
    expect(summary.tiktok.inserted).toBe(1);
    expect(await tiktokRowCount("42")).toBe(1);
  });

  it("keeps a configured empty read distinct from an unconfigured arm and a fault", async () => {
    const summary = await recordSocialMetrics({
      collectTikTokVideos: () => Promise.resolve([]),
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.tiktok).toEqual({
      configured: true,
      failed: 0,
      fetched: 0,
      inserted: 0,
      matched: 0,
      skipped: 0,
    });
  });

  it("exposes a thrown collector as failed while Postiz and the run still complete", async () => {
    await seedPost({ externalId: "postiz-ok", platform: "tiktok", trackId: "postiz-track" });

    const summary = await recordSocialMetrics({
      collectTikTokVideos: () => Promise.reject(new Error("tiktok 500")),
      fetchAnalytics: () => Promise.resolve({ kind: "metrics", metrics: metrics({ views: 12 }) }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.tiktok).toEqual({
      configured: null,
      failed: 1,
      fetched: null,
      inserted: null,
      matched: null,
      skipped: null,
    });
    expect(summary.inserted).toBe(1);
    expect(await metricsRowCount("postiz-ok")).toBe(1);
  });
});

async function seedYouTubePost(input: {
  publishedAt?: string;
  trackId: string;
  url?: string;
  videoId: string;
}): Promise<void> {
  await db.execute({
    args: [
      crypto.randomUUID(),
      input.trackId,
      "youtube",
      "published",
      input.url ?? `https://www.youtube.com/shorts/${input.videoId}`,
      input.publishedAt ?? NOW.toISOString(),
      "2026-07-01T00:00:00.000Z",
      "2026-07-01T00:00:00.000Z",
    ],
    sql: `insert into social_posts (id, track_id, platform, status, url, published_at, created_at, updated_at)
          values (?, ?, ?, ?, ?, ?, ?, ?)`,
  });
}

async function youtubeRowCount(externalId: string): Promise<number> {
  const result = await db.execute({
    args: [externalId],
    sql: `select count(*) as n from social_metrics where external_id = ? and source = 'youtube_analytics'`,
  });

  return Number(result.rows[0]?.n ?? 0);
}

const youtubeMetric = (
  id: string,
  over: Partial<YouTubeVideoMetrics> = {},
): YouTubeVideoMetrics => ({
  averageViewDurationSeconds: null,
  averageViewPercentage: null,
  comments: null,
  id,
  likes: null,
  views: null,
  watchTimeSeconds: null,
  ...over,
});

describe("recordSocialMetrics — the YouTube Analytics half", () => {
  it("lifts each post's native id, appends a youtube_analytics snapshot; a same-day re-run appends nothing", async () => {
    await seedYouTubePost({ trackId: "track-1", videoId: "abc123DEF45" });

    const collectYouTubeVideos = (videoIds: string[]) =>
      Promise.resolve(
        videoIds.map((id) =>
          youtubeMetric(id, {
            averageViewDurationSeconds: 31,
            averageViewPercentage: 62.5,
            comments: 4,
            likes: 30,
            views: 900,
            watchTimeSeconds: 2700,
          }),
        ),
      );

    const first = await recordSocialMetrics({
      collectYouTubeVideos,
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(first.youtube).toEqual({
      configured: true,
      failed: 0,
      fetched: 1,
      inserted: 1,
      matched: 1,
      skipped: 0,
    });
    expect(await youtubeRowCount("abc123DEF45")).toBe(1);

    const row = (
      await db.execute({
        args: ["abc123DEF45"],
        sql: `select * from social_metrics where external_id = ? and source = 'youtube_analytics'`,
      })
    ).rows[0] as Record<string, unknown>;
    expect(row.source).toBe("youtube_analytics");
    expect(row.platform).toBe("youtube");
    expect(row.track_id).toBe("track-1");
    expect(Number(row.views)).toBe(900);
    expect(Number(row.likes)).toBe(30);
    expect(Number(row.average_view_percentage)).toBe(62.5);
    expect(Number(row.average_view_duration_seconds)).toBe(31);
    expect(Number(row.watch_time_seconds)).toBe(2700);

    const second = await recordSocialMetrics({
      collectYouTubeVideos,
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(second.youtube.inserted).toBe(0);
    expect(await youtubeRowCount("abc123DEF45")).toBe(1);
  });

  it("stores null retention (the ~2–3 day Analytics lag) while the public counters still land", async () => {
    await seedYouTubePost({ trackId: "track-1", videoId: "freshVIDEO1" });

    const summary = await recordSocialMetrics({
      collectYouTubeVideos: (ids) =>
        Promise.resolve(ids.map((id) => youtubeMetric(id, { likes: 2, views: 40 }))),
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.youtube.inserted).toBe(1);

    const row = (
      await db.execute({
        args: ["freshVIDEO1"],
        sql: `select * from social_metrics where external_id = ? and source = 'youtube_analytics'`,
      })
    ).rows[0] as Record<string, unknown>;
    expect(Number(row.views)).toBe(40);
    expect(row.average_view_percentage).toBeNull();
    expect(row.average_view_duration_seconds).toBeNull();
    expect(row.watch_time_seconds).toBeNull();
  });

  it("coexists with the Postiz snapshot of the SAME youtube post (source disambiguates the key)", async () => {
    await db.execute({
      args: [
        crypto.randomUUID(),
        "track-x",
        "youtube",
        "published",
        "postiz-id",
        "https://www.youtube.com/shorts/nativeVID01",
        NOW.toISOString(),
        "2026-07-01T00:00:00.000Z",
        "2026-07-01T00:00:00.000Z",
      ],
      sql: `insert into social_posts (id, track_id, platform, status, external_id, url, published_at, created_at, updated_at)
            values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    });

    const summary = await recordSocialMetrics({
      collectYouTubeVideos: (ids) =>
        Promise.resolve(ids.map((id) => youtubeMetric(id, { likes: 9, views: 80 }))),
      fetchAnalytics: () =>
        Promise.resolve({ kind: "metrics", metrics: metrics({ likes: 7, views: 70 }) }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.inserted).toBe(1);
    expect(summary.youtube.inserted).toBe(1);
    expect(await metricsRowCount("postiz-id")).toBe(1);
    expect(await youtubeRowCount("nativeVID01")).toBe(1);
  });

  it("counts a post whose url has no parseable video id as skipped (never inserts)", async () => {
    await seedYouTubePost({
      trackId: "track-1",
      url: "https://www.youtube.com/@fluncle",
      videoId: "unused",
    });

    const summary = await recordSocialMetrics({
      collectYouTubeVideos: (ids) => Promise.resolve(ids.map((id) => youtubeMetric(id))),
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.youtube).toEqual({
      configured: true,
      failed: 0,
      fetched: 0,
      inserted: 0,
      matched: 0,
      skipped: 1,
    });
  });

  it("is a clean no-op when YouTube is unconnected (collector returns null)", async () => {
    await seedYouTubePost({ trackId: "track-1", videoId: "abc123DEF45" });

    const summary = await recordSocialMetrics({
      collectYouTubeVideos: () => Promise.resolve(null),
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.youtube.configured).toBe(false);
    expect(summary.youtube.failed).toBe(0);
    expect(summary.youtube.fetched).toBeNull();
    expect(await youtubeRowCount("abc123DEF45")).toBe(0);
  });

  it("runs the YouTube half even with no Postiz key (independent source)", async () => {
    delete process.env.POSTIZ_API_KEY;
    await seedYouTubePost({ trackId: "track-1", videoId: "indep00VID1" });

    const summary = await recordSocialMetrics({
      collectYouTubeVideos: (ids) =>
        Promise.resolve(ids.map((id) => youtubeMetric(id, { views: 5 }))),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.configured).toBe(false);
    expect(summary.youtube.inserted).toBe(1);
    expect(await youtubeRowCount("indep00VID1")).toBe(1);
  });

  it("keeps a configured empty read distinct from an unconfigured arm and a fault", async () => {
    await seedYouTubePost({ trackId: "track-1", videoId: "abc123DEF45" });

    const summary = await recordSocialMetrics({
      collectYouTubeVideos: () => Promise.resolve([]),
      fetchAnalytics: () => Promise.resolve({ kind: "missing" }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.youtube).toEqual({
      configured: true,
      failed: 0,
      fetched: 0,
      inserted: 0,
      matched: 1,
      skipped: 0,
    });
  });

  it("exposes a thrown collector as failed while Postiz and the run still complete", async () => {
    await seedYouTubePost({ trackId: "track-1", videoId: "abc123DEF45" });
    await seedPost({ externalId: "postiz-ok", platform: "youtube", trackId: "postiz-track" });

    const summary = await recordSocialMetrics({
      collectYouTubeVideos: () => Promise.reject(new Error("youtube 500")),
      fetchAnalytics: () => Promise.resolve({ kind: "metrics", metrics: metrics({ views: 12 }) }),
      now: NOW,
      readReferrers: () => Promise.resolve(NO_REFERRALS),
    });

    expect(summary.youtube).toEqual({
      configured: null,
      failed: 1,
      fetched: null,
      inserted: null,
      matched: null,
      skipped: null,
    });
    expect(summary.inserted).toBe(1);
    expect(await metricsRowCount("postiz-ok")).toBe(1);
  });
});

describe("native snapshot writes", () => {
  async function seedVideos(count: number) {
    const ids = Array.from({ length: count }, (_, i) => String(10000000000 + i));

    for (const id of ids) {
      await seedTikTokPost({ trackId: id, videoId: id });
      await seedYouTubePost({ trackId: id, videoId: id });
    }

    return ids.map((id) => ({ comments: null, id, likes: 1, shares: 2, views: 3 }));
  }

  it("bounds write calls at the collector limits on capture and replay", async () => {
    const videos = await seedVideos(200);
    await db.execute("update social_posts set external_id = id");
    const execute = vi.spyOn(db, "execute");
    const batch = vi.spyOn(db, "batch");

    for (const replay of [false, true]) {
      execute.mockClear();
      batch.mockClear();
      const summary = await recordSocialMetrics({
        collectTikTokVideos: async () => videos,
        collectYouTubeVideos: async (ids) => ids.map((id) => youtubeMetric(id)),
        fetchAnalytics: async () => ({ kind: "metrics", metrics: metrics() }),
        now: NOW,
        readReferrers: async () => NO_REFERRALS,
      });

      expect(summary.inserted).toBe(replay ? 0 : 25);
      expect(summary.tiktok.inserted).toBe(replay ? 0 : 200);
      expect(summary.youtube.inserted).toBe(replay ? 0 : 200);
      expect(execute.mock.calls.length + batch.mock.calls.length).toBeLessThanOrEqual(36);
      for (const [statements, mode] of batch.mock.calls) {
        expect(mode).toBe("write");
        expect(statements.length).toBeLessThanOrEqual(50);
      }
    }
  });

  it("rolls back only the rejected chunk, continues to YouTube and fills gaps on retry", async () => {
    const videos = await seedVideos(103);
    await db.execute(`create trigger reject_video before insert on social_metrics
      when new.source = 'tiktok_display' and new.external_id = '10000000052'
      begin select raise(abort, 'rejected'); end`);
    const run = () =>
      recordSocialMetrics({
        collectTikTokVideos: async () => videos,
        collectYouTubeVideos: async (ids) => ids.map((id) => youtubeMetric(id)),
        now: NOW,
        readReferrers: async () => NO_REFERRALS,
      });

    const failed = await run();
    expect(failed.tiktok).toMatchObject({ configured: null, failed: 1, inserted: null });
    expect(failed.youtube.inserted).toBe(103);
    const saved = await db.execute(
      "select external_id from social_metrics where source = 'tiktok_display' order by rowid",
    );
    expect(saved.rows.map((row) => row.external_id)).toEqual(videos.slice(0, 50).map((v) => v.id));

    await db.execute("drop trigger reject_video");
    const retry = await run();
    expect(retry.tiktok.inserted).toBe(53);
    expect(retry.youtube.inserted).toBe(0);
  });

  it("reports a lost acknowledgement as failure and skips committed rows on retry", async () => {
    const videos = await seedVideos(51);
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (statements, mode) => {
      await batch(statements, mode);
      throw new Error("lost acknowledgement");
    });
    const run = () =>
      recordSocialMetrics({
        collectTikTokVideos: async () => videos,
        collectYouTubeVideos: async () => null,
        now: NOW,
        readReferrers: async () => NO_REFERRALS,
      });

    expect((await run()).tiktok).toMatchObject({ failed: 1, inserted: null });
    expect((await run()).tiktok).toMatchObject({ failed: 0, inserted: 1 });
  });

  it("keeps the first duplicate across chunks and counts only new daily rows", async () => {
    const videos = await seedVideos(51);
    const first = videos[0];
    assert.isDefined(first);
    const summary = await recordSocialMetrics({
      collectTikTokVideos: async () => [...videos, { ...first, views: 100 }],
      collectYouTubeVideos: async () => [youtubeMetric(first.id)],
      now: NOW,
      readReferrers: async () => NO_REFERRALS,
    });

    expect(summary.tiktok).toMatchObject({ fetched: 52, inserted: 51, matched: 52, skipped: 0 });
    expect(summary.youtube.inserted).toBe(1);
    const saved = await db.execute({
      args: [first.id],
      sql: "select views, captured_at, created_at from social_metrics where source = 'tiktok_display' and external_id = ?",
    });
    expect(saved.rows).toEqual([
      { captured_at: NOW.toISOString(), created_at: NOW.toISOString(), views: 3 },
    ]);
  });
});
