import { type AddArtistRuleInput, type ArtistRule } from "@fluncle/contracts";
import { adminContractRequest, type AdminContractResponse } from "../admin-contract-api";

const MBID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function artistRuleInput(
  artistMbid: string,
  verdict: string,
  artistName?: string,
): AddArtistRuleInput {
  const cleanMbid = artistMbid.trim();
  if (!MBID_PATTERN.test(cleanMbid)) {
    throw new Error("Artist MBID must be a MusicBrainz artist MBID");
  }

  if (verdict !== "allow" && verdict !== "block" && verdict !== "unlisted") {
    throw new Error("Pass --verdict allow|block|unlisted");
  }

  const cleanName = artistName?.trim();
  if (artistName !== undefined && !cleanName) {
    throw new Error("--name must be a non-empty artist name");
  }

  return {
    artistMbid: cleanMbid.toLowerCase(),
    ...(cleanName ? { artistName: cleanName } : {}),
    verdict,
  };
}

export async function listArtistRulesCommand(): Promise<ArtistRule[]> {
  const response = await adminContractRequest("list_artist_rules", {});
  return response.rules;
}

export async function addArtistRuleCommand(input: AddArtistRuleInput): Promise<ArtistRule> {
  const response = await adminContractRequest("add_artist_rule", input);
  return response.rule;
}

export async function removeArtistRuleCommand(id: string): Promise<{ ok: true }> {
  return adminContractRequest("remove_artist_rule", { id });
}

export type EntityBioWorkItem =
  AdminContractResponse<"list_artists_missing_bio">["artists"][number];

export type EntityBioDraft = AdminContractResponse<"draft_artist_bio">;

export type EntityBioResult = AdminContractResponse<"describe_artist">;

type BioBody = { bio: string; dryRun?: boolean; finalAttempt?: boolean; promptVersion?: number };

export function buildBioBody(options: {
  bio: string;
  dryRun?: boolean;
  finalAttempt?: boolean;
  promptVersion?: number;
}): BioBody {
  const body: BioBody = { bio: options.bio };

  if (options.dryRun) {
    body.dryRun = true;
  }

  if (options.finalAttempt) {
    body.finalAttempt = true;
  }

  if (typeof options.promptVersion === "number") {
    body.promptVersion = options.promptVersion;
  }

  return body;
}

export async function describeArtistCommand(
  slug: string,
  options: { bio: string; dryRun?: boolean; finalAttempt?: boolean; promptVersion?: number },
): Promise<EntityBioResult> {
  return adminContractRequest("describe_artist", { slug, ...buildBioBody(options) });
}

export async function draftArtistBioCommand(slug: string): Promise<EntityBioDraft> {
  return adminContractRequest("draft_artist_bio", { slug });
}

export async function artistsBioQueueCommand(limit: number): Promise<EntityBioWorkItem[]> {
  const response = await adminContractRequest("list_artists_missing_bio", { limit: String(limit) });

  return response.artists;
}

export type RankArtistsSummary = AdminContractResponse<"rank_artists">["summary"];

export async function rankArtistsCommand(options: {
  countRemaining?: boolean;
  limit?: string;
}): Promise<{ summary: RankArtistsSummary }> {
  const limit = options.limit ? Number.parseInt(options.limit, 10) : undefined;

  const response = await adminContractRequest("rank_artists", {
    ...(limit ? { limit } : {}),
    ...(options.countRemaining ? { countRemaining: true } : {}),
  });

  return { summary: response.summary };
}

export type ArtistsBackfillResult = AdminContractResponse<"backfill_artists">;

export type ArtistImagesBackfillResult = AdminContractResponse<"backfill_artist_images">;

export async function backfillArtistImagesCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
): Promise<ArtistImagesBackfillResult> {
  return adminContractRequest("backfill_artist_images", {
    query: {
      dryRun: String(dryRun),
      limit: String(limit),
      ...(cursor ? { cursor } : {}),
    },
  });
}

export async function backfillArtistsCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
): Promise<ArtistsBackfillResult> {
  return adminContractRequest("backfill_artists", {
    query: {
      dryRun: String(dryRun),
      limit: String(limit),
      ...(cursor ? { cursor } : {}),
    },
  });
}
