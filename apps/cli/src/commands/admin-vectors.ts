import { type VectorServingStatus } from "@fluncle/contracts/orpc";

import { adminContractRequest, type AdminContractResponse } from "../admin-contract-api";

export type VectorTarget = "tracks";
export type VectorServingResponse = AdminContractResponse<"get_vector_serving">;

export async function getVectorServingCommand(
  _target: VectorTarget,
): Promise<VectorServingResponse> {
  return adminContractRequest("get_vector_serving", undefined);
}

export async function setVectorServingCommand(input: {
  enabled: boolean;
  target: VectorTarget;
}): Promise<VectorServingResponse> {
  return adminContractRequest("set_vector_serving", {
    enabled: input.enabled,
  });
}

export function parseVectorTarget(value: string): VectorTarget {
  if (value !== "tracks") {
    throw new Error("target must be tracks");
  }
  return value;
}

export function parseVectorEnabled(value: string): boolean {
  if (value !== "true" && value !== "false") {
    throw new Error("--enabled must be true or false");
  }
  return value === "true";
}

export function vectorServingStatusLines(status: VectorServingStatus): string[] {
  const reasons = (label: string, values: string[]) =>
    values.length === 0 ? `${label}: ready.` : `${label}: ${values.join(", ")}.`;

  return [
    `tracks: ${status.enabled ? "enabled" : "disabled"}.`,
    reasons("commissioning", status.commissioning.reasons),
    reasons("runtime", status.runtime.reasons),
  ];
}
