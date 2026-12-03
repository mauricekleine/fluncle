import { adminContractRequest, type AdminContractResponse } from "../admin-contract-api";

export type PreviewMigrationMode = PreviewMigrationResult["mode"];

export type PreviewMigrationResult = AdminContractResponse<"migrate_preview_archive">;

export async function migratePreviewArchiveCommand(args: {
  cursor?: string;
  dryRun: boolean;
  limit: number;
  mode: PreviewMigrationMode;
}): Promise<PreviewMigrationResult> {
  return adminContractRequest("migrate_preview_archive", {
    query: {
      dryRun: String(args.dryRun),
      limit: String(args.limit),
      mode: args.mode,
      ...(args.cursor ? { cursor: args.cursor } : {}),
    },
  });
}
