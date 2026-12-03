import { type NoteGate, type NoteRejection } from "@fluncle/contracts";
import { adminContractRequest, type AdminContractResponse } from "../admin-contract-api";

export type { NoteGate, NoteRejection };

type NoteRejectionsResponse = AdminContractResponse<"list_note_rejections">;

export async function noteHeldCommand(options: {
  settled?: boolean;
}): Promise<NoteRejectionsResponse> {
  return adminContractRequest("list_note_rejections", {
    open: options.settled ? "false" : undefined,
  });
}

export async function noteGateCommand(options: {
  maxOverlap?: number;
  minPhraseWords?: number;
}): Promise<NoteGate> {
  const patch: Record<string, number> = {};

  if (options.minPhraseWords !== undefined) {
    patch.minPhraseWords = options.minPhraseWords;
  }

  if (options.maxOverlap !== undefined) {
    patch.maxOverlap = options.maxOverlap;
  }

  if (Object.keys(patch).length === 0) {
    const response = await adminContractRequest("list_note_rejections", {});

    return response.gate;
  }

  const response = await adminContractRequest("update_note_gate", patch);

  return response.gate;
}
