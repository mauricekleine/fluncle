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
  certify_track: contract.certify_track,
  checkpoint_artifact_rebuild: checkpointArtifactRebuild,
  clear_wrong_audio: contract.clear_wrong_audio,
  commit_crawl_nodes: contract.commit_crawl_nodes,
  compact_artifact_changes: compactArtifactChanges,
  crawl_catalogue: contract.crawl_catalogue,
  flag_wrong_audio: contract.flag_wrong_audio,
  force_capture: contract.force_capture,
  get_anchor_apify_budget: contract.get_anchor_apify_budget,
  get_artifact_consumer: getArtifactConsumer,
  get_capture_budget: contract.get_capture_budget,
  get_crawl_status: contract.get_crawl_status,
  get_frontier_minting: contract.get_frontier_minting,
  get_operation_receipt: getOperationReceipt,
  get_projection_status: getProjectionStatus,
  get_spotify_anchor_breaker: contract.get_spotify_anchor_breaker,
  inactivate_artifact_consumer: inactivateArtifactConsumer,
  list_artifact_changes: listArtifactChanges,
  list_artifact_snapshot: listArtifactSnapshot,
  list_catalogue_tracks: contract.list_catalogue_tracks,
  list_unverified_captures: contract.list_unverified_captures,
  rank_catalogue: contract.rank_catalogue,
  read_run_ledger: readRunLedger,
  reconcile_operation_receipts: reconcileOperationReceipts,
  record_demand: contract.record_demand,
  refresh_frontier_playlists: contract.refresh_frontier_playlists,
  register_artifact_consumer: registerArtifactConsumer,
  rekey_due_work_queue: rekeyDueWorkQueue,
  requeue_anchor: contract.requeue_anchor,
  requeue_isrc_recovery: contract.requeue_isrc_recovery,
  requeue_unmatched_captures: contract.requeue_unmatched_captures,
  resolve_operation_receipt: resolveOperationReceipt,
  set_anchor_apify_budget: contract.set_anchor_apify_budget,
  set_capture_budget: contract.set_capture_budget,
  set_frontier_minting: contract.set_frontier_minting,
  set_projection_cutover: setProjectionCutover,
  set_spotify_consumer_budget: contract.set_spotify_consumer_budget,
  set_track_dismissed: contract.set_track_dismissed,
  verify_capture: contract.verify_capture,
} satisfies Partial<typeof contract>;

const includePathInBody: ReadonlySet<keyof typeof adminContract> = new Set([
  "acknowledge_artifact_changes",
  "activate_artifact_consumer",
  "checkpoint_artifact_rebuild",
  "inactivate_artifact_consumer",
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
    return encodeURIComponent(value);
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
