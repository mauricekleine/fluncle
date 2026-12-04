import { type CaptureBudgetState } from "@fluncle/contracts";
import { adminContractRequest } from "../admin-contract-api";

export async function captureBudgetCommand(): Promise<CaptureBudgetState> {
  return adminContractRequest("get_capture_budget", {});
}

export async function setCaptureBudgetCommand(input: {
  dailyBytes?: number;
  dailyTracks?: number;
  paused?: boolean;
}): Promise<CaptureBudgetState> {
  return adminContractRequest("set_capture_budget", input);
}
