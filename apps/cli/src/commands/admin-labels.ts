import {
  type ArtistRule,
  type ArtistRuleInput,
  type LabelAdminItem,
  type LabelSeedState,
  type LabelTakeOverResult,
  type MergeLabelResult,
  type MintLabelOutcome,
  type RecordLabelTriageBody,
} from "@fluncle/contracts";
import { adminContractRequest, type AdminContractResponse } from "../admin-contract-api";
import {
  buildBioBody,
  type EntityBioDraft,
  type EntityBioResult,
  type EntityBioWorkItem,
} from "./admin-artists";

const MBID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireArtistMbid(value: unknown, at: string): string {
  if (typeof value !== "string" || !MBID_PATTERN.test(value.trim())) {
    throw new Error(`${at}.artistMbid must be a MusicBrainz artist MBID`);
  }

  return value.trim().toLowerCase();
}

function requireArtistName(value: unknown, at: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${at}.artistName must be a non-empty string`);
  }

  return value.trim();
}

function requireArtistVerdict(value: unknown, at: string): "allow" | "block" {
  if (value === "allow" || value === "block") {
    return value;
  }

  throw new Error(`${at}.verdict must be 'allow' or 'block'`);
}

export function parseLabelArtistRulesJson(source: string): ArtistRuleInput[] {
  let parsed: unknown;

  try {
    parsed = JSON.parse(source) as unknown;
  } catch {
    throw new Error("Rules file must contain valid JSON");
  }

  if (!Array.isArray(parsed)) {
    throw new Error("Rules file must contain a JSON array");
  }

  if (parsed.length > 100) {
    throw new Error("Rules file may contain at most 100 artist rules");
  }

  return parsed.map((entry, index) => {
    const at = `Rules file entry ${index + 1}`;

    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`${at} must be an object`);
    }

    const value = entry as Record<string, unknown>;
    return {
      artistMbid: requireArtistMbid(value.artistMbid, at),
      artistName: requireArtistName(value.artistName, at),
      verdict: requireArtistVerdict(value.verdict, at),
    };
  });
}

export async function resolveLabel(slugOrId: string): Promise<LabelAdminItem> {
  const { labels } = await adminContractRequest("list_labels_admin", {});
  const match = labels.find((label) => label.slug === slugOrId || label.id === slugOrId);

  if (!match) {
    throw new Error(`No label with slug or id '${slugOrId}' — check \`fluncle labels\``);
  }

  return match;
}

export async function listLabelArtistRulesCommand(
  slugOrId: string,
): Promise<{ label: LabelAdminItem; rules: ArtistRule[] }> {
  const label = await resolveLabel(slugOrId);
  const response = await adminContractRequest("list_label_artist_rules", { id: label.id });

  return { label, rules: response.rules };
}

export async function replaceLabelArtistRulesCommand(
  slugOrId: string,
  rules: ArtistRuleInput[],
): Promise<{ label: LabelAdminItem; rules: ArtistRule[] }> {
  const label = await resolveLabel(slugOrId);
  const response = await adminContractRequest("replace_label_artist_rules", {
    id: label.id,
    rules,
  });

  return { label, rules: response.rules };
}

export async function mergeLabelCommand(
  losingSlug: string,
  canonicalSlug: string,
): Promise<MergeLabelResult> {
  const response = await adminContractRequest("merge_label", { canonicalSlug, slug: losingSlug });

  return response.result;
}

export async function updateLabelCommand(
  slugOrId: string,
  seedState?: LabelSeedState,
  rewalk = false,
): Promise<LabelAdminItem> {
  const match = await resolveLabel(slugOrId);

  const response = await adminContractRequest("update_label", {
    id: match.id,
    ...(rewalk ? { rewalk: true } : {}),
    ...(seedState === undefined ? {} : { seedState }),
  });

  return response.label;
}

export async function mintLabelCommand(
  mbLabelId: string,
  seedState?: LabelSeedState,
  takeOverSlug?: string,
): Promise<{ label: LabelAdminItem; outcome: MintLabelOutcome; takenOver?: LabelTakeOverResult }> {
  const mbid = mbLabelId.trim().toLowerCase();

  if (!MBID_PATTERN.test(mbid)) {
    throw new Error(`'${mbLabelId}' is not a MusicBrainz label MBID`);
  }

  const response = await adminContractRequest("mint_label", {
    mbLabelId: mbid,
    ...(seedState === undefined ? {} : { seedState }),
    ...(takeOverSlug === undefined ? {} : { takeOverSlug: takeOverSlug.trim().toLowerCase() }),
  });

  return { label: response.label, outcome: response.outcome, takenOver: response.takenOver };
}

export async function listLabelsAdminCommand(
  seedState?: LabelSeedState,
): Promise<LabelAdminItem[]> {
  const response = await adminContractRequest("list_labels_admin", { seedState });

  return response.labels;
}

export async function recordLabelTriageCommand(
  slug: string,
  payload: RecordLabelTriageBody,
): Promise<{ droppedInertRules: number; superseded: boolean; triageCheckedAt: string }> {
  const response = await adminContractRequest("record_label_triage", {
    body: payload,
    slug: slug.trim().toLowerCase(),
  });

  return {
    droppedInertRules: response.droppedInertRules,
    superseded: response.superseded,
    triageCheckedAt: response.triageCheckedAt,
  };
}

export async function describeLabelCommand(
  slug: string,
  options: { bio: string; dryRun?: boolean; finalAttempt?: boolean; promptVersion?: number },
): Promise<EntityBioResult> {
  return adminContractRequest("describe_label", { slug, ...buildBioBody(options) });
}

export async function draftLabelBioCommand(slug: string): Promise<EntityBioDraft> {
  return adminContractRequest("draft_label_bio", { slug });
}

export async function labelsBioQueueCommand(limit: number): Promise<EntityBioWorkItem[]> {
  const response = await adminContractRequest("list_labels_missing_bio", { limit: String(limit) });

  return response.labels;
}

export type LabelImagesBackfillResult = AdminContractResponse<"backfill_label_images">;

export async function backfillLabelImagesCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
): Promise<LabelImagesBackfillResult> {
  return adminContractRequest("backfill_label_images", {
    query: {
      dryRun: String(dryRun),
      limit: String(limit),
      ...(cursor ? { cursor } : {}),
    },
  });
}

export type LabelLineageBackfillResult = AdminContractResponse<"backfill_label_lineage">;

export async function backfillLabelLineageCommand(
  limit: number,
  dryRun: boolean,
  cursor?: string,
): Promise<LabelLineageBackfillResult> {
  return adminContractRequest("backfill_label_lineage", {
    query: {
      dryRun: String(dryRun),
      limit: String(limit),
      ...(cursor ? { cursor } : {}),
    },
  });
}
