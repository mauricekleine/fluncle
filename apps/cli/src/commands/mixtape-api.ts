import { adminContractRequest, type AdminContractResponse } from "../admin-contract-api";
import { CliError } from "../output";

export type MixtapeListItem = AdminContractResponse<"list_mixtapes_admin">["mixtapes"][number];

export async function mixtapeListCommand(): Promise<MixtapeListItem[]> {
  const response = await adminContractRequest("list_mixtapes_admin", undefined);

  return response.mixtapes;
}

export async function mixtapeGetCommand(idOrLogId: string): Promise<MixtapeListItem> {
  const mixtapes = await mixtapeListCommand();
  const match = mixtapes.find((mixtape) => mixtape.id === idOrLogId || mixtape.logId === idOrLogId);

  if (!match) {
    throw new CliError("mixtape_not_found", `No mixtape with id or Log ID ${idOrLogId}`);
  }

  return match;
}
