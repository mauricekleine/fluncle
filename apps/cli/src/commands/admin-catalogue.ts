import { type CatalogueResponse, type CatalogueTrackItem } from "@fluncle/contracts";
import { CatalogueLensSchema } from "@fluncle/contracts/orpc";
import {
  type AdminContractInput,
  type AdminContractResponse,
  adminContractRequest,
} from "../admin-contract-api";
import { CliError } from "../output";

export type { CatalogueTrackItem };

export type RankCatalogueSummary = {
  catalogueDuplicates: number;
  corpus: string;
  embeddedFindings: number;
  findings: number;
  prioritized: number;

  quarantined: number;
  remaining: number;
  scored: number;
};

export async function catalogueRankCommand(options: {
  countRemaining?: boolean;
  limit?: string;
}): Promise<{
  summary: RankCatalogueSummary;
  telescope?: TelescopeSyncOutcome;
}> {
  const limit = options.limit ? Number.parseInt(options.limit, 10) : undefined;

  const response = await adminContractRequest("rank_catalogue", {
    ...(limit ? { limit } : {}),
    ...(options.countRemaining ? { countRemaining: true } : {}),
  });

  return { summary: response.summary, telescope: response.telescope };
}

export type RecordDemandSummary = {
  configured: boolean;
  demandedArtists: number;
  demandedLabels: number;
  frontierPromoted: number;
  pagesRead: number;
  totalPageviews: number;
  tracksScored: number;
  unknownSlugs: number;
  window: { end: string; start: string };
};

export async function catalogueDemandCommand(): Promise<RecordDemandSummary> {
  const response = await adminContractRequest("record_demand", {});

  return response.summary;
}

export type TelescopeSyncOutcome =
  | { changed: boolean; ok: true; size: number }
  | { ok: false; reason: string };

export async function catalogueListCommand(options: {
  lens?: string;
  limit?: string;
}): Promise<CatalogueResponse> {
  const lens = CatalogueLensSchema.safeParse(options.lens ?? "ear");

  if (!lens.success) {
    throw new CliError(
      "invalid_lens",
      `Unknown lens "${options.lens}". Use one of: ${CatalogueLensSchema.options.join(", ")}`,
    );
  }

  return adminContractRequest("list_catalogue_tracks", {
    lens: lens.data,
    limit: options.limit || undefined,
  });
}

export async function clearWrongAudioCommand(trackId: string): Promise<{ cleared: boolean }> {
  return adminContractRequest("clear_wrong_audio", {
    trackId,
  });
}

export async function requeueUnmatchedCommand(): Promise<{
  requeued: number;
  skippedVetoed: number;
}> {
  return adminContractRequest("requeue_unmatched_captures", {});
}

export async function requeueAnchorCommand(
  trackIds: string[],
  clearPaid = false,
): Promise<{ paidCleared: number; requeued: number }> {
  return adminContractRequest("requeue_anchor", { clearPaid, trackIds });
}

export async function requeueIsrcRecoveryCommand(input: {
  dryRun: boolean;
  since: string;
}): Promise<{ dryRun: boolean; matched: number; requeued: number }> {
  return adminContractRequest("requeue_isrc_recovery", input);
}

export type AnchorApifyBudgetState = {
  day: string;
  dailyRows: number;
  remainingRows: number;
  rowsSent: number;
  spent: boolean;
};

export type AnchorBreakerState = {
  cooldownRemainingMs: number;
  reason: null | string;
  rungs: {
    apifyBudget: AnchorApifyBudgetState;
    apifyEnabled: boolean;
    spotifySearchEnabled: boolean;
  };
  throttlesInWindow: number;
  tripped: boolean;
  trippedAt: null | string;
  quotaHoldState: "clear" | "held" | "unknown";
  quotaHoldUntil: null | string;
  spotifyDailyCalls: null | number;
  consumerBudgets: Record<
    "anchor" | "artist_images" | "public_search",
    { callsSpent: null | number; dailyBudget: null | number }
  >;
};

export type SpotifyBudgetConsumer = "anchor" | "artist_images" | "public_search";

export async function spotifyConsumerBudgetCommand(): Promise<AnchorBreakerState> {
  return anchorBreakerCommand();
}

export async function setSpotifyConsumerBudgetCommand(
  consumer: SpotifyBudgetConsumer,
  dailyBudget: number,
): Promise<{ ok: true }> {
  return adminContractRequest("set_spotify_consumer_budget", {
    consumer,
    dailyBudget,
  });
}

export async function anchorApifyBudgetCommand(): Promise<AnchorApifyBudgetState> {
  return adminContractRequest("get_anchor_apify_budget", {});
}

export async function setAnchorApifyBudgetCommand(
  dailyRows: number,
): Promise<AnchorApifyBudgetState> {
  return adminContractRequest("set_anchor_apify_budget", { dailyRows });
}

export async function anchorBreakerCommand(): Promise<AnchorBreakerState> {
  return adminContractRequest("get_spotify_anchor_breaker", {});
}

export async function forceCaptureCommand(trackId: string): Promise<{ forced: boolean }> {
  return adminContractRequest("force_capture", {
    trackId,
  });
}

export async function flagWrongAudioCommand(trackId: string): Promise<{ flagged: boolean }> {
  return adminContractRequest("flag_wrong_audio", {
    trackId,
  });
}

export async function certifyTrackCommand(
  trackId: string,
  note?: string,
): Promise<{ logId: string }> {
  return adminContractRequest("certify_track", {
    ...(note ? { note } : {}),
    trackId,
  });
}

export async function setTrackDismissedCommand(
  trackId: string,
  dismissed: boolean,
): Promise<{ changed: boolean }> {
  return adminContractRequest("set_track_dismissed", {
    dismissed,
    trackId,
  });
}

export type CaptureVerifyItem = {
  artists: string[];
  certified: boolean;
  isrc: null | string;
  logId: null | string;
  sourceAudioKey: string;
  title: string;
  trackId: string;
};

export async function listUnverifiedCapturesCommand(options: {
  limit?: string;
}): Promise<{ tracks: CaptureVerifyItem[] }> {
  return adminContractRequest("list_unverified_captures", { limit: options.limit || undefined });
}

export async function verifyCaptureCommand(
  trackId: string,
  verdict: "match" | "mismatch" | "no-preview",
): Promise<{ action: string }> {
  return adminContractRequest("verify_capture", {
    trackId,
    verdict,
  });
}

export type CrawlPassResult = Extract<
  AdminContractResponse<"crawl_catalogue">,
  { dryRun: boolean }
>;

export type CrawlStatusResult = Extract<
  AdminContractResponse<"get_crawl_status">,
  { seedLabels: string[] }
>;

export async function crawlCatalogueCommand(
  limit: number,
  maxHop: number,
  dryRun: boolean,
): Promise<CrawlPassResult> {
  return (await adminContractRequest("crawl_catalogue", {
    query: { limit: String(limit), maxHop: String(maxHop), ...(dryRun ? { dryRun: "true" } : {}) },
  })) as CrawlPassResult;
}

export async function crawlCataloguePhaseCommand(body: unknown) {
  return adminContractRequest("crawl_catalogue", {
    body: body as AdminContractInput<"crawl_catalogue">["body"],
    query: {},
  });
}

export async function commitCrawlNodesCommand(body: unknown) {
  return adminContractRequest(
    "commit_crawl_nodes",
    body as AdminContractInput<"commit_crawl_nodes">,
  );
}

export async function crawlStatusCommand(): Promise<CrawlStatusResult> {
  return (await adminContractRequest("get_crawl_status", {})) as CrawlStatusResult;
}
