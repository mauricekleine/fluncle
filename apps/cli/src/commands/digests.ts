import { type AdminContractResponse, adminContractRequest } from "../admin-contract-api";

export type FollowDigestResponse = AdminContractResponse<"send_follow_digests">;

export async function sendFollowDigestsCommand(options: {
  cursor?: string;
  dryRun?: boolean;
  limit?: number;
}): Promise<FollowDigestResponse> {
  return adminContractRequest("send_follow_digests", options);
}

export async function getFollowDigestStateCommand(): Promise<boolean> {
  const result = await adminContractRequest("get_follow_digest_state", undefined);
  return result.paused;
}

export async function setFollowDigestStateCommand(paused: boolean): Promise<boolean> {
  const result = await adminContractRequest("set_follow_digest_state", { paused });
  return result.paused;
}
