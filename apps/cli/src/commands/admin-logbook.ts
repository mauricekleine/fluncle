import { existsSync, readFileSync } from "node:fs";
import { adminContractRequest, type AdminContractResponse } from "../admin-contract-api";
import { CliError } from "../output";

type LogbookGapsResponse = AdminContractResponse<"list_logbook_gaps">;
type LogbookEntryResponse = AdminContractResponse<"create_logbook_entry">;

export type LogbookGap = LogbookGapsResponse["gaps"][number];
export type LogbookSpentEntry = LogbookGapsResponse["spent"][number];

export async function logbookGapsCommand(
  limit?: number,
): Promise<{ gaps: LogbookGap[]; spent: LogbookSpentEntry[] }> {
  const response = await adminContractRequest("list_logbook_gaps", {
    limit: typeof limit === "number" ? String(limit) : undefined,
  });

  return { gaps: response.gaps, spent: response.spent };
}

export type LogbookWriteOptions = {
  body?: string;
  bodyFile?: string;

  promptVersion?: number;
  title?: string;
};

function resolveBody(options: LogbookWriteOptions): string {
  if (options.body !== undefined) {
    return options.body;
  }

  if (options.bodyFile !== undefined) {
    if (!existsSync(options.bodyFile)) {
      throw new CliError("file_not_found", `Body file not found: ${options.bodyFile}`);
    }

    return readFileSync(options.bodyFile, "utf-8");
  }

  throw new CliError(
    "missing_body",
    "An entry needs a body via --body <text> or --body-file <entry.md>",
  );
}

function requireTitle(options: LogbookWriteOptions): string {
  if (options.title === undefined || !options.title.trim()) {
    throw new CliError("missing_title", "An entry needs a title via --title <text>");
  }

  return options.title;
}

export async function logbookCreateCommand(
  sector: string,
  options: LogbookWriteOptions,
): Promise<LogbookEntryResponse> {
  return adminContractRequest("create_logbook_entry", {
    body: resolveBody(options),

    ...(typeof options.promptVersion === "number" ? { promptVersion: options.promptVersion } : {}),
    sector,
    title: requireTitle(options),
  });
}

export async function logbookUpdateCommand(
  sector: string,
  options: LogbookWriteOptions,
): Promise<LogbookEntryResponse> {
  return adminContractRequest("update_logbook_entry", {
    body: resolveBody(options),
    sector,
    title: requireTitle(options),
  });
}
