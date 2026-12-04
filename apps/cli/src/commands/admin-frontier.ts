import { adminContractRequest } from "../admin-contract-api";

export type FrontierRefreshSummary = {
  budgetPaused: boolean;
  building: number;
  editionOnly: number;
  failed: number;
  minted: number;
  ok: true;
  refreshed: number;
  skipped: number;
  switchOff: boolean;
  total: number;
  unchanged: number;
};

export async function frontierRefreshCommand(options: {
  limit?: string;
}): Promise<FrontierRefreshSummary> {
  const limit = options.limit ? Number.parseInt(options.limit, 10) : undefined;

  return adminContractRequest("refresh_frontier_playlists", limit ? { limit } : {});
}

export type FrontierMintingState = { ok: true; open: boolean };

export async function frontierStatusCommand(): Promise<FrontierMintingState> {
  return adminContractRequest("get_frontier_minting", {});
}

export async function frontierSetMintingCommand(open: boolean): Promise<FrontierMintingState> {
  return adminContractRequest("set_frontier_minting", { open });
}
