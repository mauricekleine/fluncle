import { existsSync, readFileSync } from "node:fs";
import { type AdminContractResponse, adminContractRequest } from "../admin-contract-api";
import { CliError } from "../output";

export type EditionListItem = AdminContractResponse<"list_editions_admin">["editions"][number];

export type NewsletterDraftOptions = {
  contentFile?: string;
  json: boolean;

  promptVersion?: number;
  subject?: string;
  windowSince?: string;
  windowUntil?: string;
};

export type NewsletterUpdateOptions = NewsletterDraftOptions;

function buildBody(
  options: NewsletterDraftOptions,
  { requireContent }: { requireContent: boolean },
): Record<string, unknown> {
  const body: Record<string, unknown> = {};

  if (options.contentFile !== undefined) {
    body.contentJson = readContentFile(options.contentFile);
  } else if (requireContent) {
    throw new CliError(
      "missing_content",
      "A draft needs the structured content payload via --content-file <edition.json>",
    );
  }

  if (requireContent && typeof options.promptVersion === "number") {
    body.promptVersion = options.promptVersion;
  }

  if (options.subject !== undefined) {
    body.subject = options.subject;
  }
  if (options.windowSince !== undefined) {
    body.windowSince = options.windowSince;
  }
  if (options.windowUntil !== undefined) {
    body.windowUntil = options.windowUntil;
  }

  return body;
}

function readContentFile(filePath: string): unknown {
  if (!existsSync(filePath)) {
    throw new CliError("file_not_found", `Edition payload file not found: ${filePath}`);
  }

  const text = readFileSync(filePath, "utf-8");

  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new CliError(
      "invalid_content_json",
      `Edition payload JSON parse failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function newsletterDraftCommand(
  options: NewsletterDraftOptions,
): Promise<AdminContractResponse<"create_edition">> {
  return adminContractRequest("create_edition", buildBody(options, { requireContent: true }));
}

export async function newsletterUpdateCommand(
  id: string,
  options: NewsletterUpdateOptions,
): Promise<AdminContractResponse<"update_edition">> {
  return adminContractRequest("update_edition", {
    ...buildBody(options, { requireContent: false }),
    id,
  });
}

export async function newsletterSendCommand(
  id: string,
): Promise<AdminContractResponse<"send_edition">> {
  return adminContractRequest("send_edition", { id });
}

export async function newsletterListCommand(): Promise<EditionListItem[]> {
  const response = await adminContractRequest("list_editions_admin", undefined);

  return response.editions;
}

export async function newsletterDeleteCommand(id: string): Promise<{ id: string }> {
  return adminContractRequest("delete_edition", { id });
}
