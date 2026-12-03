import { type TrackWorkScope } from "@fluncle/contracts";
import {
  adminContractRequest,
  type AdminContractInput,
  type AdminContractResponse,
} from "../admin-contract-api";
import { mapTrack, type RecentTrack } from "./recent";
import { trackUpdateCommand } from "./track";

const pageSize = 48;

async function fetchAdminTracks(options: {
  captureQueue?: boolean;
  hasContext?: boolean;
  hasEmbedding?: boolean;
  hasKey?: boolean;
  hasNote?: boolean;
  hasObservation?: boolean;
  hasVideo?: boolean;
  max: number;
  order: "asc" | "desc";
  retryEmptyContext?: boolean;
  status?: string;
}): Promise<RecentTrack[]> {
  const {
    captureQueue,
    hasContext,
    hasEmbedding,
    hasKey,
    hasNote,
    hasObservation,
    hasVideo,
    max,
    order,
    retryEmptyContext,
    status,
  } = options;
  const results: RecentTrack[] = [];
  let cursor: string | undefined;

  do {
    const query: AdminContractInput<"list_tracks_admin"> = { limit: String(pageSize), order };
    query.hasVideo = hasVideo === undefined ? undefined : String(hasVideo);
    query.hasKey = hasKey === undefined ? undefined : String(hasKey);
    query.hasEmbedding = hasEmbedding === undefined ? undefined : String(hasEmbedding);
    query.captureQueue = captureQueue ? "true" : undefined;
    query.hasContext = hasContext === undefined ? undefined : String(hasContext);
    query.retryEmptyContext = retryEmptyContext ? "true" : undefined;
    query.hasNote = hasNote === undefined ? undefined : String(hasNote);
    query.hasObservation = hasObservation === undefined ? undefined : String(hasObservation);
    query.status = status;
    query.cursor = cursor || undefined;

    const response = await adminContractRequest("list_tracks_admin", query);

    for (const apiTrack of response.tracks) {
      const track = mapTrack(apiTrack);

      if (track.type === "mixtape") {
        continue;
      }

      results.push(track);

      if (results.length >= max) {
        return results;
      }
    }

    cursor = "nextCursor" in response ? response.nextCursor : undefined;
  } while (cursor);

  return results;
}

export async function listCommand(options: {
  hasKey?: boolean;
  limit: number;
  order: "asc" | "desc";
}): Promise<RecentTrack[]> {
  return fetchAdminTracks({
    hasKey: options.hasKey,
    max: options.limit,
    order: options.order,
  });
}

export type QueueFilters = {
  hasObservation?: boolean;
};

export async function queueCommand(
  limit: number,
  filters: QueueFilters = {},
): Promise<RecentTrack[]> {
  return fetchAdminTracks({
    hasContext: true,
    hasObservation: filters.hasObservation,
    hasVideo: false,
    max: limit,
    order: "asc",
  });
}

export async function enrichQueueCommand(limit: number): Promise<RecentTrack[]> {
  return fetchAdminTracks({ max: limit, order: "asc", status: "queue" });
}

export async function embedQueueCommand(limit: number): Promise<RecentTrack[]> {
  return fetchAdminTracks({ hasEmbedding: false, max: limit, order: "asc" });
}

export async function captureQueueCommand(limit: number): Promise<RecentTrack[]> {
  return fetchAdminTracks({ captureQueue: true, max: limit, order: "desc" });
}

export type TrackWorkKind = "analyze" | "capture" | "embed";
export type TrackWorkPage = Pick<
  AdminContractResponse<"list_track_work">,
  "debtPending" | "dueWork" | "queued" | "tracks"
>;

export async function trackWorkCommand(options: {
  count?: boolean;
  kind: TrackWorkKind;
  limit: number;
  scope: TrackWorkScope;
}): Promise<TrackWorkPage> {
  const query: AdminContractInput<"list_track_work"> = {
    kind: options.kind,
    limit: Math.min(Math.max(1, options.limit), 200),
    scope: options.scope,
  };
  if (options.count) {
    query.count = "true";
    query.debtAware = "true";
  }

  const response = await adminContractRequest("list_track_work", query);

  return {
    debtPending: response.debtPending,
    dueWork: response.dueWork,
    queued: response.queued,
    tracks: response.tracks ?? [],
  };
}

export type RequeueAnalysisRow = {
  analyzedFrom?: string;
  bpm?: number;
  hasSourceAudio: boolean;
  key?: string;
  logId?: string;
  title: string;
  trackId: string;
};

export type RequeueAnalysisResult = {
  applied: boolean;

  failed: Array<{ error: string; trackId: string }>;

  requeued: string[];

  scanned: number;

  withSourceAudio: RequeueAnalysisRow[];

  withoutSourceAudio: RequeueAnalysisRow[];
};

export async function requeueAnalysisCommand(options: {
  apply: boolean;
  max: number;
}): Promise<RequeueAnalysisResult> {
  const findings = await fetchAdminTracks({ max: options.max, order: "asc" });

  const stale = findings.filter((track) => track.analyzedFrom !== "full");

  const rows: RequeueAnalysisRow[] = stale.map((track) => ({
    analyzedFrom: track.analyzedFrom,
    bpm: track.bpm,
    hasSourceAudio: Boolean(track.sourceAudioKey),
    key: track.key,
    logId: track.logId,
    title: track.title,
    trackId: track.trackId,
  }));

  const withSourceAudio = rows.filter((row) => row.hasSourceAudio);
  const withoutSourceAudio = rows.filter((row) => !row.hasSourceAudio);

  const requeued: string[] = [];
  const failed: Array<{ error: string; trackId: string }> = [];

  if (options.apply) {
    for (const row of rows) {
      try {
        await trackUpdateCommand(row.trackId, { status: "pending" });
        requeued.push(row.trackId);
      } catch (error) {
        failed.push({
          error: error instanceof Error ? error.message : String(error),
          trackId: row.trackId,
        });
      }
    }
  }

  return {
    applied: options.apply,
    failed,
    requeued,
    scanned: findings.length,
    withSourceAudio,
    withoutSourceAudio,
  };
}

export async function contextQueueCommand(
  limit: number,
  retryEmptyContext = false,
): Promise<RecentTrack[]> {
  return fetchAdminTracks({ hasContext: false, max: limit, order: "asc", retryEmptyContext });
}

export async function observeQueueCommand(limit: number): Promise<RecentTrack[]> {
  return fetchAdminTracks({
    hasContext: true,
    hasObservation: false,
    max: limit,
    order: "asc",
  });
}

export async function noteQueueCommand(limit: number): Promise<RecentTrack[]> {
  return fetchAdminTracks({
    hasContext: true,
    hasNote: false,
    max: limit,
    order: "asc",
  });
}

function backfillQuery(limit: number, dryRun: boolean, cursor?: string) {
  const query: NonNullable<AdminContractInput<"backfill_lastfm">["query"]> = {
    dryRun: String(dryRun),
    limit: String(limit),
  };
  if (cursor) {
    query.cursor = cursor;
  }
  return query;
}

export type LastfmBackfillResult = AdminContractResponse<"backfill_lastfm">;

export async function backfillLastfmCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
): Promise<LastfmBackfillResult> {
  return adminContractRequest("backfill_lastfm", {
    query: backfillQuery(limit, dryRun, cursor),
  });
}

export type DiscogsBackfillResult = AdminContractResponse<"backfill_discogs">;

export async function backfillDiscogsCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
): Promise<DiscogsBackfillResult> {
  return adminContractRequest("backfill_discogs", {
    query: backfillQuery(limit, dryRun, cursor),
  });
}

export type AppleMusicBackfillResult = AdminContractResponse<"backfill_apple_music">;

export async function backfillAppleMusicCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
): Promise<AppleMusicBackfillResult> {
  return adminContractRequest("backfill_apple_music", {
    query: backfillQuery(limit, dryRun, cursor),
  });
}

export type DiscogsFactsBackfillResult = AdminContractResponse<"backfill_discogs_facts">;

export async function backfillDiscogsFactsCommand(
  limit: number,
  dryRun: boolean,
): Promise<DiscogsFactsBackfillResult> {
  return adminContractRequest("backfill_discogs_facts", {
    query: backfillQuery(limit, dryRun),
  });
}

export type BeatportBackfillResult = AdminContractResponse<"backfill_beatport">;

export type DeezerBackfillResult = AdminContractResponse<"backfill_deezer">;

export async function backfillDeezerCommand(
  limit: number,
  dryRun: boolean,
): Promise<DeezerBackfillResult> {
  return adminContractRequest("backfill_deezer", {
    query: backfillQuery(limit, dryRun),
  });
}

export async function backfillBeatportCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
): Promise<BeatportBackfillResult> {
  return adminContractRequest("backfill_beatport", {
    query: backfillQuery(limit, dryRun, cursor),
  });
}

export type AppleCatalogueBackfillResult = AdminContractResponse<"backfill_apple_catalogue">;

export async function backfillAppleCatalogueCommand(
  limit: number,
  dryRun: boolean,
): Promise<AppleCatalogueBackfillResult> {
  return adminContractRequest("backfill_apple_catalogue", {
    query: backfillQuery(limit, dryRun),
  });
}

export type RecordingMbidsBackfillResult = AdminContractResponse<"backfill_recording_mbids">;

export async function backfillRecordingMbidsCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
  isrcRefreshLimit?: number,
): Promise<RecordingMbidsBackfillResult> {
  return adminContractRequest("backfill_recording_mbids", {
    query: {
      ...backfillQuery(limit, dryRun, cursor),
      isrcRefreshLimit: isrcRefreshLimit === undefined ? undefined : String(isrcRefreshLimit),
    },
  });
}

export type ArtistEdgesBackfillResult = AdminContractResponse<"backfill_artist_edges">;

export async function backfillArtistEdgesCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
): Promise<ArtistEdgesBackfillResult> {
  return adminContractRequest("backfill_artist_edges", {
    query: backfillQuery(limit, dryRun, cursor),
  });
}

export type ArtistCreditsBackfillResult = AdminContractResponse<"backfill_artist_credits">;

export async function backfillArtistCreditsCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
): Promise<ArtistCreditsBackfillResult> {
  return adminContractRequest("backfill_artist_credits", {
    query: backfillQuery(limit, dryRun, cursor),
  });
}

export type VehicleEntry = {
  addedAt: string;
  artists: string[];
  logId?: string;
  grain?: string;
  register?: string;

  palette?: string;
  title: string;
  vehicle?: string;
};

export async function vehiclesCommand(limit: number): Promise<VehicleEntry[]> {
  const tracks = await fetchAdminTracks({ hasVideo: true, max: limit, order: "desc" });

  return tracks.map((track) => ({
    addedAt: track.addedAt,
    artists: track.artists,
    grain: track.videoGrain,
    logId: track.logId,
    palette: track.videoPalette,
    register: track.videoRegister,
    title: track.title,
    vehicle: track.videoVehicle,
  }));
}

export type MixableOrderResult = AdminContractResponse<"get_mixable_order">;
export type MixOrderStop = MixableOrderResult["order"][number];

export async function mixableOrderCommand(
  logIds: string[],
  seed?: string,
): Promise<MixableOrderResult> {
  return adminContractRequest("get_mixable_order", {
    ids: logIds.join(","),
    seed: seed || undefined,
  });
}

export async function prepareTrackCapturesCommand(
  body: AdminContractInput<"prepare_track_captures">,
) {
  return adminContractRequest("prepare_track_captures", body);
}

export async function commitTrackCapturesCommand(
  body: AdminContractInput<"commit_track_captures">,
) {
  return adminContractRequest("commit_track_captures", body);
}

export async function updateTrackEmbeddingsCommand(
  body: AdminContractInput<"update_track_embeddings">,
) {
  return adminContractRequest("update_track_embeddings", body);
}
