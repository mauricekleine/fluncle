import {
  type ActorCheckpoint,
  type AnchorPaidCheckpoint,
  type CommitCheckpoint,
  clearAnchorCheckpoint,
  createAnchorCheckpoint,
  durableAnchorCheckpoint,
  readAnchorCheckpoint,
} from "./anchor-checkpoint-store";

export {
  ANCHOR_PROGRESS_DIR,
  type AnchorCandidatePayload,
  type AnchorPaidCheckpoint,
  clearAnchorCheckpoint,
  hasAnchorCheckpoint,
  listAnchorCheckpoints,
  readAnchorCheckpoint,
} from "./anchor-checkpoint-store";

export type AnchorPhaseRequest = {
  body?: unknown;
  method: "GET" | "POST";
  path: string;
};

type CommitVerdict = {
  anchored: boolean;
  apifyEligible?: boolean;
  apifyEnabled?: boolean;
  apifyIneligibleReason?: string | null;
  paidReceiptPending?: boolean;
  paidResultToken?: string;
};

const ANCHOR_PAID_RECEIPT_TTL_MS = 2 * 60 * 60 * 1000;
export function definitiveAnchorCommitRejection(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429;
}

export function checkpointAnchorCommit({
  trackId,
  ...input
}: Pick<
  AnchorPaidCheckpoint,
  "allowPaid" | "anchorQuery" | "createdAt" | "evidence" | "prepared" | "receiptAt" | "trackId"
>): CommitCheckpoint {
  const checkpoint = { ...input, stage: "commit" as const, trackId };
  createAnchorCheckpoint(checkpoint);
  return checkpoint;
}

export function disarmAnchorCommit(trackId: string): void {
  const checkpoint = readAnchorCheckpoint(trackId);
  durableAnchorCheckpoint({ ...checkpoint, allowPaid: false });
}

export function saveAnchorActorCheckpoint(checkpoint: ActorCheckpoint): void {
  durableAnchorCheckpoint(checkpoint);
}

function admitCheckpoint(
  checkpoint: AnchorPaidCheckpoint,
  paidResultToken: string,
  admittedAt = Date.now(),
): ActorCheckpoint {
  const admitted = { ...checkpoint, admittedAt, paidResultToken, stage: "admitted" as const };
  durableAnchorCheckpoint(admitted);
  return admitted;
}

export function createAnchorCommitPhase(
  runAnchorAdmissionRequest: (input: AnchorPhaseRequest) => Promise<Response>,
) {
  async function readAnchorReceiptStatus(
    checkpoint: AnchorPaidCheckpoint,
  ): Promise<{ admitted?: boolean; paidState?: null | string } | null> {
    if (!checkpoint.receiptAt) {
      return null;
    }
    const response = await runAnchorAdmissionRequest({
      body: { receiptAt: checkpoint.receiptAt, trackId: checkpoint.trackId },
      method: "POST",
      path: "/api/v1/admin/catalogue/anchor/receipt",
    });
    if (!response.ok) {
      throw new Error(`anchor ${checkpoint.trackId} receipt read failed (${response.status})`);
    }
    return (await response.json()) as { admitted?: boolean; paidState?: null | string };
  }

  async function readAnchorPendingPaidToken(checkpoint: AnchorPaidCheckpoint): Promise<string> {
    if (!checkpoint.receiptAt) {
      throw new Error(
        `anchor ${checkpoint.trackId} has no receipt timestamp for paid token recovery`,
      );
    }
    const response = await runAnchorAdmissionRequest({
      body: { receiptAt: checkpoint.receiptAt, trackId: checkpoint.trackId },
      method: "POST",
      path: "/api/v1/admin/catalogue/anchor/paid-result/token",
    });
    if (!response.ok) {
      throw new Error(
        `anchor ${checkpoint.trackId} paid token refresh failed (${response.status})`,
      );
    }
    const body = (await response.json()) as { paidResultToken?: unknown };
    if (typeof body.paidResultToken !== "string" || !body.paidResultToken) {
      throw new Error(`anchor ${checkpoint.trackId} paid token refresh returned no token`);
    }
    return body.paidResultToken;
  }

  async function resolvePaidReport(trackId: string): Promise<void> {
    const checkpoint = readAnchorCheckpoint(trackId);
    if (checkpoint.stage !== "results" || !checkpoint.receiptAt) {
      throw new Error(`anchor ${trackId} cannot resolve a report without its exact paid receipt`);
    }
    await resolveExactPaidReceipt(checkpoint);
  }

  async function resolveExactPaidReceipt(checkpoint: AnchorPaidCheckpoint): Promise<void> {
    const { trackId } = checkpoint;
    if (!checkpoint.receiptAt) {
      throw new Error(`anchor ${trackId} cannot resolve a result without its exact paid receipt`);
    }
    const response = await runAnchorAdmissionRequest({
      body: { receiptAt: checkpoint.receiptAt, trackId },
      method: "POST",
      path: "/api/v1/admin/catalogue/anchor/paid-result/resolve",
    });
    if (!response.ok) {
      throw new Error(`anchor ${trackId} paid report resolve failed (${response.status})`);
    }
    const body = (await response.json()) as { reason?: unknown };
    if (body.reason !== "unavailable" && body.reason !== "missing" && body.reason !== "settled") {
      throw new Error(`anchor ${trackId} paid report resolve returned no terminal reason`);
    }
    clearAnchorCheckpoint(trackId);
  }

  async function settleCommitCheckpoint(
    checkpoint: AnchorPaidCheckpoint,
    paidReceiptPending?: boolean,
  ): Promise<void> {
    if (paidReceiptPending === true) {
      await resolveExactPaidReceipt(checkpoint);
      return;
    }
    if (paidReceiptPending === false) {
      clearAnchorCheckpoint(checkpoint.trackId);
      return;
    }
    const receipt = await readAnchorReceiptStatus(checkpoint);
    if (receipt?.admitted === true && receipt.paidState === "pending") {
      await resolveExactPaidReceipt(checkpoint);
      return;
    }
    if (receipt?.admitted === false || receipt?.paidState === "settled") {
      clearAnchorCheckpoint(checkpoint.trackId);
      return;
    }
    throw new Error(`anchor ${checkpoint.trackId} commit receipt cannot be safely released`);
  }

  function settleRejectedCommit(
    httpStatus: number,
    checkpoint: CommitCheckpoint | string,
  ): Promise<void> | undefined {
    if (definitiveAnchorCommitRejection(httpStatus)) {
      return settleCommitCheckpoint(
        typeof checkpoint === "string" ? readAnchorCheckpoint(checkpoint) : checkpoint,
      );
    }
  }

  async function applyCommitVerdict(
    checkpoint: AnchorPaidCheckpoint,
    verdict: CommitVerdict,
    batch?: { allowPaid: boolean },
  ): Promise<string | undefined> {
    if (verdict.apifyEligible && verdict.apifyEnabled !== false && !verdict.anchored) {
      if (batch && (!batch.allowPaid || !verdict.paidResultToken)) {
        return "paid admission violated the local spend gate";
      }
      if (!verdict.paidResultToken) {
        throw new Error(`anchor ${checkpoint.trackId} paid admission has no result token`);
      }
      admitCheckpoint(checkpoint, verdict.paidResultToken);
      return;
    }
    try {
      await settleCommitCheckpoint(checkpoint, verdict.paidReceiptPending);
    } catch (error) {
      if (!batch) {
        throw error;
      }
      return error instanceof Error ? error.message : String(error);
    }
  }

  async function reconcileExpiredCommit(
    checkpoint: CommitCheckpoint,
    summary: { deferred: number },
  ): Promise<ActorCheckpoint | null> {
    const receipt = await readAnchorReceiptStatus(checkpoint);
    if (receipt?.admitted === false) {
      clearAnchorCheckpoint(checkpoint.trackId);
      summary.deferred += 1;
      return null;
    }
    if (receipt?.paidState === "settled") {
      clearAnchorCheckpoint(checkpoint.trackId);
      return null;
    }
    if (receipt?.admitted !== true || receipt.paidState !== "pending") {
      throw new Error(`anchor ${checkpoint.trackId} commit evidence expired before reconciliation`);
    }
    const admittedAt = Date.now();
    return admitCheckpoint(checkpoint, await readAnchorPendingPaidToken(checkpoint), admittedAt);
  }

  async function reconcileCommit(
    checkpoint: CommitCheckpoint,
    allowPaid: boolean,
    summary: { deferred: number; produced: number },
  ): Promise<ActorCheckpoint | null> {
    if (Date.now() - checkpoint.createdAt >= ANCHOR_PAID_RECEIPT_TTL_MS) {
      return reconcileExpiredCommit(checkpoint, summary);
    }
    const response = await runAnchorAdmissionRequest({
      body: {
        evidence: checkpoint.evidence,
        prepared: checkpoint.prepared,
        ...(checkpoint.allowPaid === false || !allowPaid ? { allowPaid: false } : {}),
      },
      method: "POST",
      path: "/api/v1/admin/catalogue/anchor/commit",
    });
    if (!response.ok) {
      if (definitiveAnchorCommitRejection(response.status)) {
        const receipt = await readAnchorReceiptStatus(checkpoint);
        if (receipt?.admitted === false || receipt?.paidState === "settled") {
          clearAnchorCheckpoint(checkpoint.trackId);
          summary.deferred += 1;
          return null;
        }
      }
      throw new Error(`anchor ${checkpoint.trackId} commit replay failed (${response.status})`);
    }
    const verdict = (await response.json()) as CommitVerdict;
    if (verdict.anchored) {
      await settleCommitCheckpoint(checkpoint, verdict.paidReceiptPending);
      summary.produced += 1;
      return null;
    }
    let paidResultToken = verdict.paidResultToken;
    if (!paidResultToken && verdict.paidReceiptPending === true) {
      paidResultToken = await readAnchorPendingPaidToken(checkpoint);
    } else if (
      !paidResultToken &&
      checkpoint.receiptAt &&
      verdict.paidReceiptPending === undefined
    ) {
      const receipt = await readAnchorReceiptStatus(checkpoint);
      if (receipt?.admitted === true && receipt.paidState === "pending") {
        paidResultToken = await readAnchorPendingPaidToken(checkpoint);
      } else if (receipt?.paidState === "settled") {
        clearAnchorCheckpoint(checkpoint.trackId);
        return null;
      } else if (receipt?.admitted === true) {
        throw new Error(`anchor ${checkpoint.trackId} paid receipt differs from its checkpoint`);
      }
    }
    if (!paidResultToken) {
      if (verdict.apifyIneligibleReason === "awaiting_paid_result") {
        throw new Error(`anchor ${checkpoint.trackId} paid receipt differs from its checkpoint`);
      }
      await settleCommitCheckpoint(checkpoint, verdict.paidReceiptPending);
      summary.deferred += 1;
      return null;
    }
    return admitCheckpoint(checkpoint, paidResultToken);
  }

  return {
    applyCommitVerdict,
    readAnchorPendingPaidToken,
    readAnchorReceiptStatus,
    reconcileCommit,
    resolvePaidReport,
    settleRejectedCommit,
  };
}
