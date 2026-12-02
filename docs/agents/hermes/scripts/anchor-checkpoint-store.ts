import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ANCHOR_PROGRESS_DIR =
  process.env.FLUNCLE_ANCHOR_PROGRESS_DIR ??
  join(process.env.HOME ?? tmpdir(), ".fluncle-anchor-progress");
export type AnchorCandidatePayload = {
  albumImageUrl?: null | string;
  artists: { id?: null | string; name: string }[];
  durationMs?: null | number;
  isrc?: null | string;
  spotifyTrackId: string;
  title: string;
};

type ActorStage = "actor_started" | "admitted" | "results";

type CheckpointFields = {
  admittedAt?: number;
  allowPaid?: boolean;
  anchorQuery: string;
  actorQueries?: string[];
  actorStartedAt?: number;
  candidates?: AnchorCandidatePayload[];
  createdAt: number;
  evidence: string;
  paidResultToken?: string;
  receiptAt?: string;
  apifyRunId?: string;
  prepared: string;
  trackId: string;
};

export type CommitCheckpoint = CheckpointFields & { stage: "commit" };
export type ActorCheckpoint = CheckpointFields & { stage: ActorStage };
export type AnchorPaidCheckpoint = CommitCheckpoint | ActorCheckpoint;

function anchorCheckpointPath(trackId: string): string {
  const id = createHash("sha256").update(trackId).digest("hex");
  return join(ANCHOR_PROGRESS_DIR, `${id}.json`);
}

export function durableAnchorCheckpoint(checkpoint: AnchorPaidCheckpoint): void {
  mkdirSync(ANCHOR_PROGRESS_DIR, { mode: 0o700, recursive: true });
  chmodSync(ANCHOR_PROGRESS_DIR, 0o700);
  const path = anchorCheckpointPath(checkpoint.trackId);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const file = openSync(temporary, "w", 0o600);
  try {
    writeFileSync(file, JSON.stringify(checkpoint));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temporary, path);
  const directory = openSync(ANCHOR_PROGRESS_DIR, "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

export function createAnchorCheckpoint(checkpoint: AnchorPaidCheckpoint): void {
  mkdirSync(ANCHOR_PROGRESS_DIR, { mode: 0o700, recursive: true });
  chmodSync(ANCHOR_PROGRESS_DIR, 0o700);
  const path = anchorCheckpointPath(checkpoint.trackId);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const file = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(file, JSON.stringify(checkpoint));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    linkSync(temporary, path);
    const directory = openSync(ANCHOR_PROGRESS_DIR, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function clearAnchorCheckpoint(trackId: string): void {
  const path = anchorCheckpointPath(trackId);
  rmSync(path, { force: true });
  const directory = openSync(ANCHOR_PROGRESS_DIR, "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

export function readAnchorCheckpoint(trackId: string): AnchorPaidCheckpoint {
  const checkpoint = JSON.parse(
    readFileSync(anchorCheckpointPath(trackId), "utf8"),
  ) as AnchorPaidCheckpoint;
  if (
    checkpoint.trackId !== trackId ||
    !checkpoint.anchorQuery ||
    !checkpoint.prepared ||
    !checkpoint.evidence ||
    !["commit", "admitted", "actor_started", "results"].includes(checkpoint.stage) ||
    !Number.isSafeInteger(checkpoint.createdAt) ||
    (checkpoint.actorStartedAt !== undefined && !Number.isSafeInteger(checkpoint.actorStartedAt)) ||
    (checkpoint.actorQueries !== undefined &&
      (!Array.isArray(checkpoint.actorQueries) ||
        checkpoint.actorQueries.length === 0 ||
        !checkpoint.actorQueries.every((query) => typeof query === "string" && query.length > 0) ||
        !checkpoint.actorQueries.includes(checkpoint.anchorQuery)))
  ) {
    throw new Error(`invalid anchor paid checkpoint for ${trackId}`);
  }
  return checkpoint;
}

export function listAnchorCheckpoints(): {
  checkpoints: AnchorPaidCheckpoint[];
  errors: { file: string; message: string }[];
} {
  mkdirSync(ANCHOR_PROGRESS_DIR, { mode: 0o700, recursive: true });
  const checkpoints: AnchorPaidCheckpoint[] = [];
  const errors: { file: string; message: string }[] = [];
  for (const name of readdirSync(ANCHOR_PROGRESS_DIR).filter((file) => file.endsWith(".json"))) {
    try {
      const path = join(ANCHOR_PROGRESS_DIR, name);
      const checkpoint = JSON.parse(readFileSync(path, "utf8")) as AnchorPaidCheckpoint;
      if (path !== anchorCheckpointPath(checkpoint.trackId)) {
        throw new Error(`invalid anchor paid checkpoint filename ${name}`);
      }
      checkpoints.push(readAnchorCheckpoint(checkpoint.trackId));
    } catch (error) {
      errors.push({ file: name, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { checkpoints, errors };
}

export function hasAnchorCheckpoint(trackId: string): boolean {
  return existsSync(anchorCheckpointPath(trackId));
}
