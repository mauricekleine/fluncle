import { type ObservationGate, type ObservationRejection } from "@fluncle/contracts";
import { adminContractRequest, type AdminContractResponse } from "../admin-contract-api";

export type { ObservationGate, ObservationRejection };

type ObservationRejectionsResponse = AdminContractResponse<"list_observation_rejections">;

export async function observationHeldCommand(options: {
  settled?: boolean;
}): Promise<ObservationRejectionsResponse> {
  return adminContractRequest("list_observation_rejections", {
    open: options.settled ? "false" : undefined,
  });
}

export async function observationGateCommand(options: {
  maxOverlap?: number;
  minPhraseWords?: number;
}): Promise<ObservationGate> {
  const patch: Record<string, number> = {};

  if (options.minPhraseWords !== undefined) {
    patch.minPhraseWords = options.minPhraseWords;
  }

  if (options.maxOverlap !== undefined) {
    patch.maxOverlap = options.maxOverlap;
  }

  if (Object.keys(patch).length === 0) {
    const response = await adminContractRequest("list_observation_rejections", {});

    return response.gate;
  }

  const response = await adminContractRequest("update_observation_gate", patch);

  return response.gate;
}
