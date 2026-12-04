import { adminContractRequest, type AdminContractResponse } from "../admin-contract-api";

export type CoverMastersKind = "album" | "artist";

export type CoverMastersBackfillResult = AdminContractResponse<"backfill_cover_masters">;

export async function backfillCoverMastersCommand(
  kind: CoverMastersKind,
  limit: number,
  dryRun: boolean,
  cursor?: string,
  retryNone = false,
): Promise<CoverMastersBackfillResult> {
  return adminContractRequest("backfill_cover_masters", {
    query: {
      dryRun: String(dryRun),
      kind,
      limit: String(limit),
      ...(cursor ? { cursor } : {}),
      retry: retryNone ? "none" : undefined,
    },
  });
}
