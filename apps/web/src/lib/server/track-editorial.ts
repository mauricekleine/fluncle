import { FOUND_BASE, trackMedia } from "../media";
import { recordNoteAttempt } from "./backfill";
import { parseEditorialNote } from "./http-errors";
import { gateNoteText, noteEchoError, scoreNoteEcho, type NoteNeighbor } from "./note";
import { getNoteEchoThresholds, recordNoteRejection } from "./note-rejections";
import { buildContextQuery, fetchTrackContext, gateObservationScript } from "./observation";
import { observationEchoError, scoreObservationEcho } from "./observation-echo";
import { observationNeighbours } from "./observation-neighbours";
import { renderAndStoreObservation } from "./observation-render";
import { getObservationEchoThresholds, recordObservationRejection } from "./observation-rejections";
import { fillEmptyNote, updateTrack } from "./track-update";
import {
  getObservationProvenance,
  getSimilarFindings,
  getTrackByIdOrLogId,
  getTrackContextNote,
} from "./tracks";

export class EditorialTrackError extends Error {
  constructor(
    readonly reason: "not_found" | "no_log_id",
    readonly trackId: string,
  ) {
    super(reason);
  }
}

async function lookupTrack(trackId: string) {
  const track = await getTrackByIdOrLogId(trackId);

  if (!track) {
    throw new EditorialTrackError("not_found", trackId);
  }

  return track;
}

async function requireEditorialTrack(trackId: string) {
  const track = await lookupTrack(trackId);

  if (!track.logId) {
    throw new EditorialTrackError("no_log_id", trackId);
  }

  return { logId: track.logId, track };
}

const NOTE_NEIGHBOR_LIMIT = 6;

async function noteNeighbors(trackId: string): Promise<NoteNeighbor[]> {
  const findings = await getSimilarFindings(trackId, NOTE_NEIGHBOR_LIMIT);

  return findings.flatMap((finding) =>
    finding.logId && finding.note?.trim()
      ? [{ logId: finding.logId, note: finding.note.trim() }]
      : [],
  );
}

export async function generateTrackObservation(body: {
  contextNote?: string;
  durationMs?: number;
  durationTargetSec: number;
  force: boolean;
  promptVersion?: number;
  script: unknown;
  trackId: string;
  voiceId?: string;
}) {
  const idOrLogId = body.trackId;
  const { logId, track } = await requireEditorialTrack(idOrLogId);

  const { force } = body;

  if (track.observationAudioUrl && !force) {
    const existingBase = encodeURIComponent(logId);

    return {
      audioUrl: track.observationAudioUrl,
      durationMs: track.observationDurationMs ?? 0,
      generatedAt: track.observationGeneratedAt ?? "",
      jsonUrl: `${FOUND_BASE}/${existingBase}/observation.json`,
      logId,
      skipped: true as const,
      textUrl: trackMedia(logId).observationTextUrl,
      trackId: track.trackId,
      voiceId: "",
    };
  }

  const script = gateObservationScript(body.script, [...track.artists, track.title]);
  let promptVersion = typeof body.promptVersion === "number" ? body.promptVersion : null;

  if (force && typeof body.promptVersion !== "number") {
    const stored = await getObservationProvenance(track.trackId);

    if (stored.script !== null && stored.script === script) {
      promptVersion = stored.promptVersion;
    }
  }

  if (!force) {
    const neighbors = await observationNeighbours(track.trackId);
    const thresholds = await getObservationEchoThresholds();
    const echo = scoreObservationEcho(script, neighbors, thresholds);

    if (echo.echoes) {
      try {
        await recordObservationRejection(track.trackId, script, echo, thresholds);
      } catch (ledgerError) {
        console.error("observe_track: failed to hold the rejected observation", ledgerError);
      }

      throw observationEchoError(echo);
    }
  }

  return renderAndStoreObservation(track, script, {
    ...(body.contextNote !== undefined ? { contextNote: body.contextNote } : {}),
    ...(body.durationMs !== undefined ? { durationMs: body.durationMs } : {}),
    durationTargetSec: body.durationTargetSec,
    promptVersion,
    ...(body.voiceId !== undefined ? { voiceId: body.voiceId } : {}),
  });
}

export async function refreshTrackContext(input: {
  query?: string;
  refresh: boolean;
  trackId: string;
}) {
  const idOrLogId = input.trackId;
  const { logId, track } = await requireEditorialTrack(idOrLogId);

  const { refresh } = input;
  const existing = await getTrackContextNote(track.trackId);

  if (existing?.trim() && !refresh) {
    return {
      contextNote: existing,
      logId,
      skipped: true as const,
      sources: [],
      trackId: track.trackId,
    };
  }

  const query = input.query ?? buildContextQuery(track);
  const fetched = await fetchTrackContext(
    query,
    {
      logId,
      trackId: track.trackId,
    },

    { isrc: track.isrc },
  );

  if (fetched.status === "resolved" && fetched.contextNote.trim()) {
    await updateTrack(track.trackId, {
      contextNote: fetched.contextNote,

      contextPromptVersion: fetched.promptVersion,
      contextStatus: "resolved",
    });
  } else if (refresh && existing?.trim()) {
  } else {
    await updateTrack(track.trackId, { contextStatus: fetched.status });
  }

  const contextNote =
    fetched.status === "resolved" && fetched.contextNote.trim()
      ? fetched.contextNote
      : refresh && existing?.trim()
        ? existing
        : fetched.contextNote;

  return {
    contextNote,
    logId,
    sources: fetched.sources,
    trackId: track.trackId,
  };
}

export async function authorTrackNote(body: {
  dryRun: boolean;
  note: unknown;
  promptVersion?: number;
  trackId: string;
}) {
  const idOrLogId = body.trackId;

  const { dryRun } = body;
  const { logId, track } = await requireEditorialTrack(idOrLogId);

  if (!dryRun && track.note?.trim()) {
    await recordNoteAttempt(track.trackId, false);

    return {
      logId,
      note: track.note,
      skipped: true as const,
      trackId: track.trackId,
    };
  }

  const note = gateNoteText(body.note, [...track.artists, track.title]);

  const neighbors = await noteNeighbors(track.trackId);
  const thresholds = await getNoteEchoThresholds();
  const echo = scoreNoteEcho(note, neighbors, thresholds);

  if (echo.echoes) {
    if (!dryRun) {
      try {
        await recordNoteRejection(track.trackId, note, echo, thresholds);
      } catch (ledgerError) {
        console.error("note_track: failed to hold the rejected note", ledgerError);
      }
    }

    throw noteEchoError(echo);
  }

  if (dryRun) {
    return {
      dryRun: true as const,
      echo: { logId: echo.logId, overlap: echo.overlap, phrase: echo.phrase },
      logId,
      neighbors: neighbors.map((neighbor) => neighbor.logId),
      note,
      trackId: track.trackId,
    };
  }

  const filled = await fillEmptyNote(
    track.trackId,
    parseEditorialNote(note) ?? note,
    body.promptVersion,
  );

  if (!filled) {
    await recordNoteAttempt(track.trackId, false);
    const current = await lookupTrack(idOrLogId);

    return {
      logId,
      note: current.note ?? note,
      skipped: true as const,
      trackId: track.trackId,
    };
  }

  await recordNoteAttempt(track.trackId, true);

  return {
    echo: { logId: echo.logId, overlap: echo.overlap, phrase: echo.phrase },
    logId,
    note,
    trackId: track.trackId,
  };
}
