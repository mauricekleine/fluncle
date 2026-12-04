import { OPERATION_RECEIPT_REPAIR_LIMIT_MAX } from "@fluncle/contracts/orpc";

import { type AdminContractResponse, adminContractRequest } from "../admin-contract-api";

type OperationReceiptSummary = AdminContractResponse<"get_operation_receipt">["receipt"];

export async function getOperationReceiptCommand(operationKey: string) {
  return adminContractRequest("get_operation_receipt", {
    operationKey,
  });
}

export async function repairOperationReceiptsCommand(input: {
  limit: number;
  staleBefore: string;
}) {
  return adminContractRequest("reconcile_operation_receipts", input);
}

export async function reconcileOperationReceiptCommand(input: {
  operationId: string;
  operationKey: string;
  requestDigest: string;
}) {
  return adminContractRequest("resolve_operation_receipt", input);
}

export function parseOperationReceiptRepairLimit(value: string): number {
  const limit = Number(value);

  if (!Number.isSafeInteger(limit) || limit < 1 || limit > OPERATION_RECEIPT_REPAIR_LIMIT_MAX) {
    throw new Error(
      `--limit must be a whole number from 1 through ${OPERATION_RECEIPT_REPAIR_LIMIT_MAX}`,
    );
  }

  return limit;
}

export function parseOperationReceiptFence(value: string): string {
  const time = Date.parse(value);

  if (!Number.isFinite(time) || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new Error("--stale-before must be an ISO timestamp with an explicit offset");
  }

  return new Date(time).toISOString();
}

export function operationReceiptLines(receipt: OperationReceiptSummary): string[] {
  const lines = [`Outcome: ${receipt.outcome}`];

  if (receipt.operationId !== null) {
    lines.push(`Operation: ${receipt.operationId}`);
  }
  if (receipt.state !== null) {
    lines.push(`State: ${receipt.state}`);
  }
  if (receipt.resultIdentity !== null) {
    lines.push(`Result: ${receipt.resultIdentity}`);
  }
  if (receipt.updatedAt !== null) {
    lines.push(`Updated: ${receipt.updatedAt}`);
  }

  return lines;
}
