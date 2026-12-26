import { Data, Effect } from "effect";
import { runServerEffect } from "./effect/runtime";
import { type FetchImpl, readOptionalEnv } from "./env";
import { getDb, typedRows } from "./db";
import { type DueWorkStatement, dueWorkSourceMutationStatements } from "./due-work";
import { markCrawlProjectionRepairsFromSelectStatement } from "./crawl-due-work";
import { SA_HOSTNAME } from "./simple-analytics";

export const DEMAND_WINDOW_DAYS = 30;

export const DEMAND_PAGE_LIMIT = 1000;

const SA_TIMEOUT_MS = 20_000;

type SimpleAnalyticsPage = {
  pageviews?: number;
  value?: string;
  visitors?: number;
};

type SimpleAnalyticsReferrer = {
  pageviews?: number;
  value?: string;
  visitors?: number;
};

const SOCIAL_REFERRER_HOSTS: Record<string, string[]> = {
  bluesky: ["bsky.app", "bsky.social"],
  facebook: ["facebook.com", "fb.com", "fb.me"],
  instagram: ["instagram.com"],
  reddit: ["reddit.com", "redd.it"],
  tiktok: ["tiktok.com"],
  x: ["t.co", "twitter.com", "x.com"],
  youtube: ["youtube.com", "youtu.be"],
};

export type SocialReferralArrival = { pageviews: number; platform: string };

export type SocialReferralsResult = {
  arrivals: SocialReferralArrival[];

  configured: boolean;

  total: number;

  window: { end: string; start: string };
};

export type RecordDemandSummary = {
  configured: boolean;

  demandedArtists: number;

  demandedLabels: number;

  frontierPromoted: number;

  pagesRead: number;

  window: { end: string; start: string };

  totalPageviews: number;

  tracksScored: number;

  unknownSlugs: number;
};

export type RecordDemandOptions = {
  fetchImpl?: FetchImpl;

  now?: Date;
};

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function extractEntityPath(
  rawValue: string,
): { kind: "artist" | "label"; slug: string } | undefined {
  const path = rawValue.split(/[?#]/)[0] ?? "";
  const match = path.match(/^\/(artist|label)\/([^/]+)$/);

  if (!match) {
    return undefined;
  }

  const kind = match[1] === "artist" ? "artist" : "label";
  let slug: string;

  try {
    slug = decodeURIComponent(match[2] ?? "");
  } catch {
    slug = match[2] ?? "";
  }

  return slug ? { kind, slug } : undefined;
}

export function summarizeDemand(pages: SimpleAnalyticsPage[]): {
  artists: Map<string, number>;
  labels: Map<string, number>;
} {
  const artists = new Map<string, number>();
  const labels = new Map<string, number>();

  for (const page of pages) {
    const entity = typeof page.value === "string" ? extractEntityPath(page.value) : undefined;

    if (!entity) {
      continue;
    }

    const pageviews = typeof page.pageviews === "number" && page.pageviews > 0 ? page.pageviews : 0;

    if (pageviews === 0) {
      continue;
    }

    const bucket = entity.kind === "artist" ? artists : labels;

    bucket.set(entity.slug, (bucket.get(entity.slug) ?? 0) + pageviews);
  }

  return { artists, labels };
}

class DemandTimeout extends Data.TaggedError("DemandTimeout")<{
  message: string;
}> {}

class DemandHttpFailed extends Data.TaggedError("DemandHttpFailed")<{
  message: string;
  status: number;
}> {}

class DemandParseFailed extends Data.TaggedError("DemandParseFailed")<{
  cause: unknown;
}> {}

class DemandUnreachable extends Data.TaggedError("DemandUnreachable")<{
  cause: unknown;
}> {}

function fetchAnalytics<T>(
  key: string,
  window: { end: string; start: string },
  fetchImpl: FetchImpl,
  field: "pages" | "referrers",
): Promise<T[]> {
  const url =
    `https://simpleanalytics.com/${SA_HOSTNAME}.json` +
    `?version=5&fields=${field}&start=${window.start}&end=${window.end}&limit=${DEMAND_PAGE_LIMIT}` +
    (field === "pages" ? "&pages=/artist/*,/label/*" : "");
  const operation = field === "pages" ? "read" : "referrers read";

  return runServerEffect(
    Effect.suspend(() => {
      let readingBody = false;

      return Effect.tryPromise({
        catch: (cause) =>
          cause instanceof DemandHttpFailed
            ? cause
            : readingBody
              ? new DemandParseFailed({ cause })
              : new DemandUnreachable({ cause }),
        try: async (signal) => {
          const response = await fetchImpl(url, { headers: { "Api-Key": key }, signal });
          readingBody = true;

          if (!response.ok) {
            throw new DemandHttpFailed({
              message: `Simple Analytics ${operation} failed (${response.status}): ${(await response.text()).slice(0, 200)}`,
              status: response.status,
            });
          }

          const body = (await response.json()) as { pages?: T[]; referrers?: T[] };
          const entries = body[field];

          return Array.isArray(entries) ? entries : [];
        },
      }).pipe(
        Effect.timeoutOrElse({
          duration: SA_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(new DemandTimeout({ message: `Simple Analytics ${operation} timed out` })),
        }),
        Effect.tapError((error) =>
          Effect.logWarning("demand.request-failed").pipe(
            Effect.annotateLogs({
              error,
              failure: error._tag,
              field,
              ...(error instanceof DemandHttpFailed ? { status: error.status } : {}),
            }),
          ),
        ),
      );
    }),
  );
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

export const TRACKS_SCORED_SQL = `select count(*) as n from tracks indexed by tracks_demand_score_idx
  where demand_score is not null`;

const DEMAND_WRITE_CHUNK_SIZE = 250;

type TrackScoreChange = { score: null | number; track_id: string };

type FrontierRankChange = {
  external_id: string;
  id: string;
  kind: string;
  label_slug: null | string;
};

function chunksOf<T>(items: readonly T[]): T[][] {
  const chunks: T[][] = [];

  for (let start = 0; start < items.length; start += DEMAND_WRITE_CHUNK_SIZE) {
    chunks.push(items.slice(start, start + DEMAND_WRITE_CHUNK_SIZE));
  }

  return chunks;
}

function scoreValues(count: number): string {
  return Array.from({ length: count }, () => "(?, ?)").join(", ");
}

export function trackScoreChangesStatement(
  artistScores: ReadonlyMap<string, number>,
  labelScores: ReadonlyMap<string, number>,
): DueWorkStatement {
  const arms: string[] = [];

  if (artistScores.size > 0) {
    arms.push(`select track_artists.track_id as track_id, demand.column2 as score
        from (values ${scoreValues(artistScores.size)}) demand
        cross join track_artists on track_artists.artist_id = demand.column1`);
  }

  if (labelScores.size > 0) {
    arms.push(`select tracks.track_id as track_id, demand.column2 as score
        from (values ${scoreValues(labelScores.size)}) demand
        cross join labels on labels.slug = demand.column1
        cross join tracks on tracks.label_id = labels.id`);
  }

  const contributions =
    arms.length > 0 ? arms.join(" union all ") : "select null as track_id, null as score where 0";

  return {
    args: [...artistScores, ...labelScores].flat(),
    sql: `with desired as materialized (
        select track_id, sum(score) as score from (${contributions}) group by track_id
      )
      select tracks.track_id, desired.score
      from desired cross join tracks on tracks.track_id = desired.track_id
      where tracks.demand_score is not desired.score
      union all
      select track_id, null as score from tracks indexed by tracks_demand_score_idx
      where demand_score is not null and track_id not in (select track_id from desired)`,
  };
}

function frontierRepairStatements(
  changes: readonly FrontierRankChange[],
  options: { now: string; sourceVersion: string },
): DueWorkStatement[] {
  const sources = {
    artist: new Set(changes.filter((row) => row.kind === "artist").map((row) => row.external_id)),
    label: new Set(changes.flatMap((row) => row.label_slug ?? [])),
  };

  return (["artist", "label"] as const).flatMap((sourceType) => {
    const ids = [...sources[sourceType]];

    return ids.length === 0
      ? []
      : [
          markCrawlProjectionRepairsFromSelectStatement(
            sourceType,
            {
              args: ids,
              sql: `select column1 as source_id from (values ${ids.map(() => "(?)").join(", ")})`,
            },
            options,
          ),
        ];
  });
}

export async function recordDemand(
  options: RecordDemandOptions = {},
): Promise<RecordDemandSummary> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? new Date();
  const end = isoDate(now);
  const start = isoDate(new Date(now.getTime() - DEMAND_WINDOW_DAYS * 24 * 60 * 60 * 1000));
  const window = { end, start };

  const key = await readOptionalEnv("SIMPLE_ANALYTICS_API_KEY");

  if (!key) {
    return {
      configured: false,
      demandedArtists: 0,
      demandedLabels: 0,
      frontierPromoted: 0,
      pagesRead: 0,
      totalPageviews: 0,
      tracksScored: 0,
      unknownSlugs: 0,
      window,
    };
  }

  const pages = await fetchAnalytics<SimpleAnalyticsPage>(key, window, fetchImpl, "pages");
  const { artists: artistDemandBySlug, labels: labelDemandBySlug } = summarizeDemand(pages);

  const db = await getDb();

  const artistDemandById = new Map<string, { mbid: null | string; pageviews: number }>();
  const labelDemandBySlugResolved = new Map<string, number>();
  const demandedArtistMbids: string[] = [];

  if (artistDemandBySlug.size > 0) {
    const slugs = [...artistDemandBySlug.keys()];
    const rows = typedRows<{ id: string; mbid: null | string; slug: string }>(
      (
        await db.execute({
          args: slugs,
          sql: `select id, slug, mbid from artists where slug in (${placeholders(slugs.length)})`,
        })
      ).rows,
    );

    for (const row of rows) {
      const pageviews = artistDemandBySlug.get(row.slug) ?? 0;

      artistDemandById.set(row.id, { mbid: row.mbid, pageviews });

      if (typeof row.mbid === "string" && row.mbid) {
        demandedArtistMbids.push(row.mbid);
      }
    }
  }

  if (labelDemandBySlug.size > 0) {
    const slugs = [...labelDemandBySlug.keys()];
    const rows = typedRows<{ slug: string }>(
      (
        await db.execute({
          args: slugs,
          sql: `select slug from labels where slug in (${placeholders(slugs.length)})`,
        })
      ).rows,
    );

    for (const row of rows) {
      labelDemandBySlugResolved.set(row.slug, labelDemandBySlug.get(row.slug) ?? 0);
    }
  }

  const demandedArtistIds = [...artistDemandById.keys()];
  const demandedLabelSlugs = [...labelDemandBySlugResolved.keys()];
  const writeTime = now.toISOString();
  const sourceVersion = `demand-rewrite:${crypto.randomUUID()}`;
  const wantedNodeIds = demandedArtistMbids.map((mbid) => `musicbrainz:artist:${mbid}`);
  const matches: string[] = [];
  if (demandedLabelSlugs.length > 0) {
    matches.push(`label_slug in (${placeholders(demandedLabelSlugs.length)})`);
  }
  if (wantedNodeIds.length > 0) {
    matches.push(`id in (${placeholders(wantedNodeIds.length)})`);
  }
  const wantedNodes = matches.join(" or ") || "0";
  const wantedArgs = [...demandedLabelSlugs, ...wantedNodeIds];
  const [scoreChangesResult, demotedResult, promotedNodesResult] = await Promise.all([
    db.execute(
      trackScoreChangesStatement(
        new Map([...artistDemandById].map(([id, demand]) => [id, demand.pageviews])),
        labelDemandBySlugResolved,
      ),
    ),
    db.execute({
      args: wantedArgs,
      sql: `select id, kind, external_id, label_slug from crawl_frontier
            where demand_rank = 0 and (state = 'pending' and (${wantedNodes})) is not true`,
    }),
    db.execute({
      args: wantedArgs,
      sql: `select id, kind, external_id, label_slug from crawl_frontier
            where demand_rank <> 0 and +state = 'pending' and (${wantedNodes})`,
    }),
  ]);

  for (const changes of chunksOf(typedRows<TrackScoreChange>(scoreChangesResult.rows))) {
    await db.batch(
      dueWorkSourceMutationStatements(
        [
          {
            args: changes.flatMap((change) => [change.track_id, change.score]),
            sql: `update tracks set demand_score = demand.column2
                  from (values ${scoreValues(changes.length)}) demand
                  where tracks.track_id = demand.column1`,
          },
        ],
        changes.map((change) => ({ subjectId: change.track_id, subjectType: "track" })),
        { markerVersion: sourceVersion, now: writeTime, producer: "demand-score-rewrite" },
      ),
      "write",
    );
  }

  for (const nodes of chunksOf(typedRows<FrontierRankChange>(demotedResult.rows))) {
    await db.batch(
      [
        {
          args: nodes.map((node) => node.id),
          sql: `update crawl_frontier set demand_rank = 1 where id in (${placeholders(nodes.length)})`,
        },
        ...frontierRepairStatements(nodes, { now: writeTime, sourceVersion }),
      ],
      "write",
    );
  }

  for (const nodes of chunksOf(typedRows<FrontierRankChange>(promotedNodesResult.rows))) {
    await db.batch(
      [
        {
          args: nodes.map((node) => node.id),
          sql: `update crawl_frontier set demand_rank = 0
                where id in (${placeholders(nodes.length)}) and state = 'pending'`,
        },
        ...frontierRepairStatements(nodes, { now: writeTime, sourceVersion }),
      ],
      "write",
    );
  }

  let tracksScored = 0;

  if (demandedArtistIds.length > 0 || demandedLabelSlugs.length > 0) {
    const scoredResult = await db.execute({ args: [], sql: TRACKS_SCORED_SQL });

    tracksScored = Number(typedRows<{ n: number }>(scoredResult.rows)[0]?.n ?? 0);
  }

  const promotedResult = await db.execute({
    args: [],
    sql: `select count(*) as n from crawl_frontier where state = 'pending' and demand_rank = 0`,
  });
  const frontierPromoted = Number(typedRows<{ n: number }>(promotedResult.rows)[0]?.n ?? 0);

  const requestedSlugs = artistDemandBySlug.size + labelDemandBySlug.size;
  const resolvedSlugs = artistDemandById.size + labelDemandBySlugResolved.size;
  const totalPageviews =
    [...artistDemandById.values()].reduce((sum, demand) => sum + demand.pageviews, 0) +
    [...labelDemandBySlugResolved.values()].reduce((sum, pageviews) => sum + pageviews, 0);

  return {
    configured: true,
    demandedArtists: artistDemandById.size,
    demandedLabels: labelDemandBySlugResolved.size,
    frontierPromoted,
    pagesRead: pages.length,
    totalPageviews,
    tracksScored,
    unknownSlugs: requestedSlugs - resolvedSlugs,
    window,
  };
}

export function classifySocialReferrer(rawValue: string): string | undefined {
  const host = rawValue.trim().toLowerCase();

  if (!host) {
    return undefined;
  }

  for (const [platform, needles] of Object.entries(SOCIAL_REFERRER_HOSTS)) {
    if (needles.some((needle) => host.includes(needle))) {
      return platform;
    }
  }

  return undefined;
}

export function summarizeReferrers(referrers: SimpleAnalyticsReferrer[]): SocialReferralArrival[] {
  const byPlatform = new Map<string, number>();

  for (const referrer of referrers) {
    const platform =
      typeof referrer.value === "string" ? classifySocialReferrer(referrer.value) : undefined;

    if (!platform) {
      continue;
    }

    const pageviews =
      typeof referrer.pageviews === "number" && referrer.pageviews > 0 ? referrer.pageviews : 0;

    if (pageviews === 0) {
      continue;
    }

    byPlatform.set(platform, (byPlatform.get(platform) ?? 0) + pageviews);
  }

  return [...byPlatform.entries()]
    .map(([platform, pageviews]) => ({ pageviews, platform }))
    .sort((a, b) => b.pageviews - a.pageviews);
}

export async function readSocialReferrers(
  options: RecordDemandOptions = {},
): Promise<SocialReferralsResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? new Date();
  const end = isoDate(now);
  const start = isoDate(new Date(now.getTime() - DEMAND_WINDOW_DAYS * 24 * 60 * 60 * 1000));
  const window = { end, start };

  const key = await readOptionalEnv("SIMPLE_ANALYTICS_API_KEY");

  if (!key) {
    return { arrivals: [], configured: false, total: 0, window };
  }

  const referrers = await fetchAnalytics<SimpleAnalyticsReferrer>(
    key,
    window,
    fetchImpl,
    "referrers",
  );
  const arrivals = summarizeReferrers(referrers);
  const total = arrivals.reduce((sum, arrival) => sum + arrival.pageviews, 0);

  return { arrivals, configured: true, total, window };
}
