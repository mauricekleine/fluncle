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
  type contract,
  getAttention,
  listUnresolvedArtists,
  resolveArtist,
} from "@fluncle/contracts/orpc";
import { type InferContractRouterInputs, type InferContractRouterOutputs } from "@orpc/contract";
import { adminApiGet, adminApiPost, adminApiPut, adminRequest } from "./api";

const attentionAndResolutionContract = {
  get_attention: getAttention,
  list_unresolved_artists: listUnresolvedArtists,
  resolve_artist: resolveArtist,
} satisfies Partial<typeof contract>;

const adminContract = {
  ...attentionAndResolutionContract,
  acknowledge_artifact_changes: acknowledgeArtifactChanges,
  activate_artifact_consumer: activateArtifactConsumer,
  advance_projection: advanceProjection,
  checkpoint_artifact_rebuild: checkpointArtifactRebuild,
  compact_artifact_changes: compactArtifactChanges,
  get_artifact_consumer: getArtifactConsumer,
  get_operation_receipt: getOperationReceipt,
  get_projection_status: getProjectionStatus,
  inactivate_artifact_consumer: inactivateArtifactConsumer,
  list_artifact_changes: listArtifactChanges,
  list_artifact_snapshot: listArtifactSnapshot,
  read_run_ledger: readRunLedger,
  reconcile_operation_receipts: reconcileOperationReceipts,
  register_artifact_consumer: registerArtifactConsumer,
  rekey_due_work_queue: rekeyDueWorkQueue,
  resolve_operation_receipt: resolveOperationReceipt,
  set_projection_cutover: setProjectionCutover,
} satisfies Partial<typeof contract>;

const includePathInBody: ReadonlySet<keyof typeof adminContract> = new Set([
  "acknowledge_artifact_changes",
  "activate_artifact_consumer",
  "checkpoint_artifact_rebuild",
  "inactivate_artifact_consumer",
]);

type Inputs = InferContractRouterInputs<typeof adminContract>;
type Outputs = InferContractRouterOutputs<typeof adminContract>;

export type AdminContractResponse<Operation extends keyof typeof adminContract> =
  Outputs[Operation];

export async function adminContractRequest<Operation extends keyof typeof adminContract>(
  operation: Operation,
  input: Inputs[Operation],
): Promise<Outputs[Operation]> {
  const { method, path } = adminContract[operation]["~orpc"].route;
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

    const pathWithQuery = query.size ? `${url}?${query}` : url;
    return Object.hasOwn(attentionAndResolutionContract, operation)
      ? adminRequest<Outputs[Operation]>(pathWithQuery)
      : adminApiGet<Outputs[Operation]>(pathWithQuery);
  }

  if (method === "POST" && Object.hasOwn(attentionAndResolutionContract, operation)) {
    return adminRequest<Outputs[Operation]>(url, method);
  }

  const body = includePathInBody.has(operation) ? input : Object.fromEntries(params);
  if (method === "POST") {
    return adminApiPost<Outputs[Operation]>(url, body);
  }
  if (method === "PUT") {
    return adminApiPut<Outputs[Operation]>(url, body);
  }
  throw new TypeError(operation);
}
