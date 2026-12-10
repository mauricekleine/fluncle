import { type InferContractRouterInputs } from "@orpc/contract";
import { type Client } from "@libsql/client";
import { type contract } from "@fluncle/contracts/orpc";
import { getDb } from "../db";
import { adminAuth } from "../orpc-auth";
import { ApiError } from "../api-error";
import {
  healthSnapshotOperationKey,
  healthSnapshotRequestDigest,
  type HealthCheckInput,
  normalizeHealthSnapshot,
  recordHealthSnapshotWithReceiptFor,
} from "../status";
import { type Implementer, toFault } from "./_shared";

type RecordHealthInput = InferContractRouterInputs<typeof contract>["record_health"];
type RawCheck = RecordHealthInput["checks"][number];

function normalizeCheck(check: RawCheck): HealthCheckInput {
  return {
    latencyMs: check.latencyMs,
    message: check.message,
    service: check.service,
    status: check.status,
    transitioned: check.transitioned,
  };
}

export async function recordHealthSnapshotRequestFor(
  db: Client,
  input: RecordHealthInput,
): Promise<void> {
  const snapshot = normalizeHealthSnapshot(input.at, input.checks.map(normalizeCheck));
  const expectedOperationKey = healthSnapshotOperationKey(input.producer, snapshot.at);
  if (input.operationKey !== expectedOperationKey) {
    throw new ApiError(
      "operation_key_mismatch",
      "The operation key does not identify this health snapshot.",
      409,
    );
  }

  const expectedRequestDigest = await healthSnapshotRequestDigest(
    input.producer,
    snapshot.at,
    snapshot.checks,
  );
  if (input.requestDigest !== expectedRequestDigest) {
    throw new ApiError(
      "operation_receipt_digest_mismatch",
      "The request digest does not identify this health snapshot.",
      409,
    );
  }

  const outcome = await recordHealthSnapshotWithReceiptFor(
    db,
    input.operationKey,
    input.producer,
    snapshot.at,
    snapshot.checks,
  );
  if (outcome.outcome === "committed") {
    return;
  }

  if (outcome.outcome === "conflict") {
    throw new ApiError(
      "operation_receipt_digest_mismatch",
      "The operation key is already bound to a different health snapshot.",
      409,
    );
  }

  if (outcome.outcome === "in-progress" || outcome.outcome === "rejected") {
    throw new ApiError(
      "operation_receipt_terminal",
      "The operation receipt is not eligible for automatic replay.",
      409,
    );
  }

  throw new ApiError(
    "operation_receipt_unavailable",
    "The operation outcome could not be reconciled safely.",
    503,
  );
}

export function adminHealthHandlers(os: Implementer) {
  const recordHealthHandler = os.record_health.use(adminAuth).handler(async ({ input }) => {
    try {
      await recordHealthSnapshotRequestFor(await getDb(), input);
      return { ok: true as const };
    } catch (error) {
      throw toFault(error);
    }
  });

  return {
    record_health: recordHealthHandler,
  };
}
