import { adminContractRequest } from "../admin-contract-api";

export async function publishAdvanceCommand() {
  return adminContractRequest("advance_publish_queue", {});
}

export async function publishAdvancePauseCommand(paused: boolean): Promise<boolean> {
  const response = await adminContractRequest("set_publish_advance", { paused });
  return response.paused;
}
