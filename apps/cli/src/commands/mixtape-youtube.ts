import { statSync } from "node:fs";
import { adminContractRequest } from "../admin-contract-api";
import { CliError } from "../output";
import { mixtapeListCommand } from "./mixtape-api";
import { startMixtapeYoutubeAuth } from "./mixtape-oauth-transport";

export type YoutubeDistributeResult = { url: string; videoId: string };
export type YoutubeResyncResult = { url: string; videoId: string };

const MAX_UPLOAD_ATTEMPTS = 6;

type YoutubeVideoResource = { id?: string };

export async function distributeYoutube(
  mixtapeId: string,
  videoPath: string,
  onProgress?: (message: string) => void,
): Promise<YoutubeDistributeResult> {
  const contentLength = fileSize(videoPath);
  const contentType = "video/mp4";

  onProgress?.(`Opening YouTube upload session (${formatBytes(contentLength)})`);
  let session = await initiate(mixtapeId, contentLength, contentType);

  let offset = 0;
  let attempts = 0;
  let lastFailure: unknown;
  let videoId: string | undefined;

  while (videoId === undefined) {
    attempts += 1;

    if (attempts > MAX_UPLOAD_ATTEMPTS) {
      const failure = new CliError(
        "youtube_upload_failed",
        `YouTube upload did not complete after ${MAX_UPLOAD_ATTEMPTS} attempts`,
      );
      failure.cause = lastFailure;
      throw failure;
    }

    onProgress?.(
      offset > 0
        ? `Resuming upload at ${formatBytes(offset)} / ${formatBytes(contentLength)}`
        : `Uploading video → YouTube`,
    );

    const upload = await putChunk({
      accessToken: session.accessToken,
      contentLength,
      contentType,
      offset,
      sessionUri: session.sessionUri,
      videoPath,
    }).catch((error: unknown) => {
      lastFailure = error;
      return null;
    });

    let result = upload ?? (await queryStatus(session, contentLength));
    if (result.response.status === 401) {
      onProgress?.("Access token expired, re-minting and resuming");
      session = { accessToken: await mintToken(), sessionUri: session.sessionUri };
      result = await queryStatus(session, contentLength);
    }

    const { response } = result;
    if (upload && (response.status === 404 || response.status === 410)) {
      onProgress?.("Upload session expired, re-initiating");
      session = await initiate(mixtapeId, contentLength, contentType);
      offset = 0;
      continue;
    }

    if (response.status === 200 || response.status === 201) {
      if (typeof result.videoId !== "string" || !result.videoId) {
        throw new CliError(
          "youtube_no_video_id",
          "YouTube returned no video id on upload completion",
        );
      }
      videoId = result.videoId;
      break;
    }

    if (result.offset !== undefined && result.offset >= 0 && result.offset < contentLength) {
      offset = result.offset;
      continue;
    }

    const detail = (await response.text().catch(() => "")).slice(0, 400);
    throw new CliError(
      "youtube_put_failed",
      `YouTube upload PUT failed (${response.status} ${response.statusText})${detail ? `: ${detail}` : ""}`,
    );
  }

  onProgress?.("Recording the YouTube link");
  await adminContractRequest("finalize_mixtape_youtube", { mixtapeId, videoId });

  return { url: `https://youtu.be/${videoId}`, videoId };
}

export async function publishYoutubeCommand(idOrLogId: string): Promise<{ url: string }> {
  const mixtapeId = await resolveMixtapeId(idOrLogId);
  const response = await adminContractRequest("publish_mixtape_youtube", { mixtapeId });

  return { url: response.url };
}

export async function resyncYoutube(mixtapeId: string): Promise<YoutubeResyncResult> {
  const response = await adminContractRequest("resync_mixtape_youtube", { mixtapeId });

  return { url: response.url, videoId: response.videoId };
}

export async function authYoutubeCommand(): Promise<void> {
  const response = await startMixtapeYoutubeAuth();

  console.log(`Open this link in the browser you're logged into /admin with:

${response.authUrl}

It hands you off to Google. Signed out? Log in there and it resumes on its own.
The link is good for 10 minutes; run this again if it expires.
After approving access, Google returns to the Fluncle admin callback and stores the refresh token server-side.`);
}

async function initiate(
  mixtapeId: string,
  contentLength: number,
  contentType: string,
): Promise<{ accessToken: string; sessionUri: string }> {
  const response = await adminContractRequest("initiate_mixtape_youtube", {
    contentLength,
    contentType,
    mixtapeId,
  });

  return { accessToken: response.accessToken, sessionUri: response.sessionUri };
}

async function mintToken(): Promise<string> {
  const response = await adminContractRequest("mint_youtube_token", undefined);

  return response.accessToken;
}

async function sendPut(sessionUri: string, init: RequestInit, unconfirmedOffset = 0) {
  const response = await fetch(sessionUri, { ...init, method: "PUT" });
  if (response.status === 308) {
    const range = response.headers.get("Range");
    return { offset: range === null ? unconfirmedOffset : nextOffset(range, -1), response };
  }
  if (response.status !== 200 && response.status !== 201) {
    return { response };
  }

  const video = (await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  })) as YoutubeVideoResource | null;
  return { response, videoId: video?.id };
}

async function putChunk(args: {
  accessToken: string;
  contentLength: number;
  contentType: string;
  offset: number;
  sessionUri: string;
  videoPath: string;
}) {
  const { accessToken, contentLength, contentType, offset, sessionUri, videoPath } = args;

  const body = Bun.file(videoPath).slice(offset);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Length": String(body.size),
    "Content-Type": contentType,
  };

  if (offset > 0) {
    headers["Content-Range"] = `bytes ${offset}-${contentLength - 1}/${contentLength}`;
  }

  return sendPut(sessionUri, { body: body.stream(), headers }, offset);
}

function queryStatus(session: { accessToken: string; sessionUri: string }, contentLength: number) {
  return sendPut(session.sessionUri, {
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      "Content-Length": "0",
      "Content-Range": `bytes */${contentLength}`,
    },
  });
}

export function nextOffset(rangeHeader: string | null, fallback: number): number {
  if (!rangeHeader) {
    return fallback;
  }

  const match = rangeHeader.match(/^bytes=0-(\d+)$/);

  if (!match) {
    return fallback;
  }

  return Number(match[1]) + 1;
}

async function resolveMixtapeId(idOrLogId: string): Promise<string> {
  const mixtapes = await mixtapeListCommand();
  const match = mixtapes.find((mixtape) => mixtape.id === idOrLogId || mixtape.logId === idOrLogId);

  if (!match?.id) {
    throw new CliError("mixtape_not_found", `No mixtape with id or Log ID ${idOrLogId}`);
  }

  return match.id;
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    throw new CliError("video_not_found", `Cannot read video file at ${path}`);
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  }

  if (bytes >= 1024 ** 2) {
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }

  return `${bytes} B`;
}
