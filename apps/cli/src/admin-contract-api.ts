import {
  acknowledgeArtifactChanges,
  activateArtifactConsumer,
  advanceProjection,
  checkpointArtifactRebuild,
  compactArtifactChanges,
  getArtifactConsumer,
  getOperationReceipt,
  getProjectionStatus,
  inactivateArtifactConsumer,
  listArtifactChanges,
  listArtifactSnapshot,
  readRunLedger,
  reconcileOperationReceipts,
  registerArtifactConsumer,
  rekeyDueWorkQueue,
  resolveOperationReceipt,
  setProjectionCutover,
  contract,
  getAttention,
  listUnresolvedArtists,
  resolveArtist,
} from "@fluncle/contracts/orpc";
import { type InferContractRouterInputs, type InferContractRouterOutputs } from "@orpc/contract";
import {
  adminApiDelete,
  adminApiGet,
  adminApiPatch,
  adminApiPost,
  adminApiPut,
  adminRequest,
} from "./api";

const attentionAndResolutionContract = {
  get_attention: getAttention,
  list_unresolved_artists: listUnresolvedArtists,
  resolve_artist: resolveArtist,
} satisfies Partial<typeof contract>;

const catalogueEntityContract = {
  add_artist_rule: contract.add_artist_rule,
  backfill_artist_images: contract.backfill_artist_images,
  backfill_artists: contract.backfill_artists,
  backfill_cover_masters: contract.backfill_cover_masters,
  backfill_label_images: contract.backfill_label_images,
  backfill_label_lineage: contract.backfill_label_lineage,
  describe_album: contract.describe_album,
  describe_artist: contract.describe_artist,
  describe_label: contract.describe_label,
  draft_album_bio: contract.draft_album_bio,
  draft_artist_bio: contract.draft_artist_bio,
  draft_label_bio: contract.draft_label_bio,
  list_albums_missing_bio: contract.list_albums_missing_bio,
  list_artist_rules: contract.list_artist_rules,
  list_artists_missing_bio: contract.list_artists_missing_bio,
  list_label_artist_rules: contract.list_label_artist_rules,
  list_labels_admin: contract.list_labels_admin,
  list_labels_missing_bio: contract.list_labels_missing_bio,
  merge_label: contract.merge_label,
  mint_label: contract.mint_label,
  rank_artists: contract.rank_artists,
  record_label_triage: contract.record_label_triage,
  remove_artist_rule: contract.remove_artist_rule,
  replace_label_artist_rules: contract.replace_label_artist_rules,
  update_label: contract.update_label,
} satisfies Partial<typeof contract>;

const adminContract = {
  ...attentionAndResolutionContract,
  ...catalogueEntityContract,
  acknowledge_artifact_changes: acknowledgeArtifactChanges,
  activate_artifact_consumer: activateArtifactConsumer,
  advance_projection: advanceProjection,
  advance_publish_queue: contract.advance_publish_queue,
  approve_submission: contract.approve_submission,
  backfill_apple_catalogue: contract.backfill_apple_catalogue,
  backfill_apple_music: contract.backfill_apple_music,
  backfill_artist_credits: contract.backfill_artist_credits,
  backfill_artist_edges: contract.backfill_artist_edges,
  backfill_beatport: contract.backfill_beatport,
  backfill_deezer: contract.backfill_deezer,
  backfill_discogs: contract.backfill_discogs,
  backfill_discogs_facts: contract.backfill_discogs_facts,
  backfill_lastfm: contract.backfill_lastfm,
  backfill_recording_mbids: contract.backfill_recording_mbids,
  capture_post_urls: contract.capture_post_urls,
  certify_track: contract.certify_track,
  checkpoint_artifact_rebuild: checkpointArtifactRebuild,
  clear_capture_source: contract.clear_capture_source,
  clear_wrong_audio: contract.clear_wrong_audio,
  commit_crawl_nodes: contract.commit_crawl_nodes,
  commit_track_captures: contract.commit_track_captures,
  compact_artifact_changes: compactArtifactChanges,
  context_track: contract.context_track,
  crawl_catalogue: contract.crawl_catalogue,
  create_edition: contract.create_edition,
  create_logbook_entry: contract.create_logbook_entry,
  create_recording: contract.create_recording,
  delete_edition: contract.delete_edition,
  delete_recording: contract.delete_recording,
  draft_track_social: contract.draft_track_social,
  exchange_lastfm_session: contract.exchange_lastfm_session,
  finalize_clip_cut: contract.finalize_clip_cut,
  finalize_mixtape_mixcloud: contract.finalize_mixtape_mixcloud,
  finalize_mixtape_youtube: contract.finalize_mixtape_youtube,
  finalize_track_video: contract.finalize_track_video,
  flag_wrong_audio: contract.flag_wrong_audio,
  force_capture: contract.force_capture,
  get_anchor_apify_budget: contract.get_anchor_apify_budget,
  get_artifact_consumer: getArtifactConsumer,
  get_capture_budget: contract.get_capture_budget,
  get_crawl_status: contract.get_crawl_status,
  get_follow_digest_state: contract.get_follow_digest_state,
  get_frontier_minting: contract.get_frontier_minting,
  get_mixable_order: contract.get_mixable_order,
  get_mixtape_social: contract.get_mixtape_social,
  get_operation_receipt: getOperationReceipt,
  get_projection_status: getProjectionStatus,
  get_prompt: contract.get_prompt,
  get_recording: contract.get_recording,
  get_spotify_anchor_breaker: contract.get_spotify_anchor_breaker,
  get_submission: contract.get_submission,
  get_track_admin: contract.get_track_admin,
  get_vector_serving: contract.get_vector_serving,
  inactivate_artifact_consumer: inactivateArtifactConsumer,
  initiate_mixtape_youtube: contract.initiate_mixtape_youtube,
  list_artifact_changes: listArtifactChanges,
  list_artifact_snapshot: listArtifactSnapshot,
  list_catalogue_tracks: contract.list_catalogue_tracks,
  list_clip_posts: contract.list_clip_posts,
  list_clips: contract.list_clips,
  list_editions_admin: contract.list_editions_admin,
  list_galaxies_admin: contract.list_galaxies_admin,
  list_logbook_gaps: contract.list_logbook_gaps,
  list_mixtapes_admin: contract.list_mixtapes_admin,
  list_note_rejections: contract.list_note_rejections,
  list_observation_rejections: contract.list_observation_rejections,
  list_prompts: contract.list_prompts,
  list_recordings: contract.list_recordings,
  list_submissions: contract.list_submissions,
  list_track_embeddings: contract.list_track_embeddings,
  list_track_social: contract.list_track_social,
  list_track_work: contract.list_track_work,
  list_tracks_admin: contract.list_tracks_admin,
  list_unverified_captures: contract.list_unverified_captures,
  migrate_preview_archive: contract.migrate_preview_archive,
  mint_mixcloud_token: contract.mint_mixcloud_token,
  mint_youtube_token: contract.mint_youtube_token,
  note_track: contract.note_track,
  observe_track: contract.observe_track,
  pin_capture_source: contract.pin_capture_source,
  prepare_track_captures: contract.prepare_track_captures,
  presign_clip_upload: contract.presign_clip_upload,
  presign_recording_upload: contract.presign_recording_upload,
  presign_track_video_uploads: contract.presign_track_video_uploads,
  promote_recording: contract.promote_recording,
  publish_mixtape_youtube: contract.publish_mixtape_youtube,
  publish_track: contract.publish_track,
  purge_video: contract.purge_video,
  rank_catalogue: contract.rank_catalogue,
  read_run_ledger: readRunLedger,
  reconcile_operation_receipts: reconcileOperationReceipts,
  record_demand: contract.record_demand,
  record_platform_stats: contract.record_platform_stats,
  refresh_frontier_playlists: contract.refresh_frontier_playlists,
  register_artifact_consumer: registerArtifactConsumer,
  reject_submission: contract.reject_submission,
  rekey_due_work_queue: rekeyDueWorkQueue,
  replace_recording_cues: contract.replace_recording_cues,
  requeue_anchor: contract.requeue_anchor,
  requeue_isrc_recovery: contract.requeue_isrc_recovery,
  requeue_unmatched_captures: contract.requeue_unmatched_captures,
  requeue_video: contract.requeue_video,
  resolve_operation_receipt: resolveOperationReceipt,
  resync_mixtape_mixcloud: contract.resync_mixtape_mixcloud,
  resync_mixtape_youtube: contract.resync_mixtape_youtube,
  revoke_admin_grants: contract.revoke_admin_grants,
  send_edition: contract.send_edition,
  send_follow_digests: contract.send_follow_digests,
  set_anchor_apify_budget: contract.set_anchor_apify_budget,
  set_capture_budget: contract.set_capture_budget,
  set_clip_drip: contract.set_clip_drip,
  set_clip_schedule: contract.set_clip_schedule,
  set_follow_digest_state: contract.set_follow_digest_state,
  set_frontier_minting: contract.set_frontier_minting,
  set_projection_cutover: setProjectionCutover,
  set_publish_advance: contract.set_publish_advance,
  set_spotify_consumer_budget: contract.set_spotify_consumer_budget,
  set_track_dismissed: contract.set_track_dismissed,
  set_vector_serving: contract.set_vector_serving,
  start_lastfm_auth: contract.start_lastfm_auth,
  triage_submission: contract.triage_submission,
  update_edition: contract.update_edition,
  update_galaxy_map: contract.update_galaxy_map,
  update_logbook_entry: contract.update_logbook_entry,
  update_mixtape: contract.update_mixtape,
  update_note_gate: contract.update_note_gate,
  update_observation_gate: contract.update_observation_gate,
  update_prompt: contract.update_prompt,
  update_recording: contract.update_recording,
  update_track: contract.update_track,
  update_track_embeddings: contract.update_track_embeddings,
  update_track_social: contract.update_track_social,
  verify_capture: contract.verify_capture,
} satisfies Partial<typeof contract>;

const includePathInBody: ReadonlySet<keyof typeof adminContract> = new Set([
  "acknowledge_artifact_changes",
  "activate_artifact_consumer",
  "checkpoint_artifact_rebuild",
  "inactivate_artifact_consumer",
]);

const bodylessPosts: ReadonlySet<keyof typeof adminContract> = new Set([
  "approve_submission",
  "draft_track_social",
  "finalize_clip_cut",
  "promote_recording",
  "publish_mixtape_youtube",
  "purge_video",
  "reject_submission",
  "requeue_video",
  "resync_mixtape_mixcloud",
  "resync_mixtape_youtube",
  "send_edition",
]);

type ContractInputs = InferContractRouterInputs<typeof adminContract>;
type Inputs = Omit<ContractInputs, "record_label_triage"> & {
  record_label_triage: {
    slug: ContractInputs["record_label_triage"]["slug"];
    body: Omit<ContractInputs["record_label_triage"], "slug">;
  };
};
type Outputs = InferContractRouterOutputs<typeof adminContract>;

export type AdminContractInput<Operation extends keyof typeof adminContract> = Inputs[Operation];

export type AdminContractResponse<Operation extends keyof typeof adminContract> =
  Outputs[Operation];

export async function adminContractRequest<Operation extends keyof typeof adminContract>(
  operation: Operation,
  input: Inputs[Operation],
): Promise<Outputs[Operation]> {
  const { inputStructure, method, path } = adminContract[operation]["~orpc"].route;
  if (!path) {
    throw new TypeError(operation);
  }

  const params = new Map<string, unknown>(Object.entries(input ?? {}));
  const route = path.replace(/\{([^}]+)\}/g, (_placeholder, key: string) => {
    const value = params.get(key);
    if (typeof value !== "string") {
      throw new TypeError(key);
    }
    params.delete(key);
    return key === "platform" &&
      (operation === "draft_track_social" || operation === "update_track_social")
      ? value
      : encodeURIComponent(value);
  });

  const url = `/api/v1${route}`;
  if (method === "GET") {
    const pathWithQuery = appendQuery(url, params, operation === "list_unverified_captures");
    return Object.hasOwn(attentionAndResolutionContract, operation)
      ? adminRequest<Outputs[Operation]>(pathWithQuery)
      : adminApiGet<Outputs[Operation]>(pathWithQuery);
  }

  if (method === "POST" && Object.hasOwn(attentionAndResolutionContract, operation)) {
    return adminRequest<Outputs[Operation]>(url, method);
  }

  if (method === "POST" && inputStructure === "detailed") {
    const { body, query } = input as { body?: unknown; query?: Record<string, unknown> };
    const pathWithQuery = appendQuery(url, Object.entries(query ?? {}));
    return body === undefined
      ? adminApiPost<Outputs[Operation]>(pathWithQuery)
      : adminApiPost<Outputs[Operation]>(pathWithQuery, body);
  }

  if (method === "DELETE") {
    return adminApiDelete<Outputs[Operation]>(url);
  }
  if (operation === "record_label_triage") {
    return adminApiPost<Outputs[Operation]>(url, (input as Inputs["record_label_triage"]).body);
  }
  if (method === "POST" && bodylessPosts.has(operation)) {
    return adminApiPost<Outputs[Operation]>(url);
  }

  const body =
    path === route || includePathInBody.has(operation) ? input : Object.fromEntries(params);
  if (method === "POST") {
    return adminApiPost<Outputs[Operation]>(url, body);
  }
  if (method === "PATCH") {
    return adminApiPatch<Outputs[Operation]>(url, body);
  }
  if (method === "PUT") {
    return adminApiPut<Outputs[Operation]>(url, body);
  }
  throw new TypeError(operation);
}

function appendQuery(
  url: string,
  params: Iterable<readonly [string, unknown]>,
  includeEmptyQuery = false,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of params) {
    if (value === undefined) {
      continue;
    }
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new TypeError(key);
    }
    query.append(key, String(value));
  }

  return query.size || includeEmptyQuery ? `${url}?${query}` : url;
}
