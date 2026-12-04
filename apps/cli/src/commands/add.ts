import { adminContractRequest, type AdminContractResponse } from "../admin-contract-api";

type AddOptions = {
  note?: string;
  dryRun?: boolean;
  json?: boolean;
};

export type AddCommandResult = Omit<AdminContractResponse<"publish_track">, "ok">;

export async function addCommand(
  spotifyUrl: string,
  options: AddOptions,
): Promise<AddCommandResult> {
  const result = await adminContractRequest("publish_track", {
    dryRun: options.dryRun,
    note: options.note,
    spotifyUrl,
  });

  if (!options.json) {
    console.log(result.message);

    if (result.track.logId && !result.message.includes("Log ID:")) {
      console.log(`Log ID: fluncle://${result.track.logId}`);
    }

    if (result.track.logPageUrl) {
      console.log(`Log: ${result.track.logPageUrl}`);
    }
  }

  return result;
}
