import { type AdminContractResponse, adminContractRequest } from "../admin-contract-api";

export type ReachCollectResult = AdminContractResponse<"record_platform_stats">;

export async function reachCollectCommand(): Promise<ReachCollectResult> {
  return adminContractRequest("record_platform_stats", {});
}
