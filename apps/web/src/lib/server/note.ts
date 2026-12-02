import { NOTE_MAX_LENGTH } from "../log-prose";
import { type EchoThresholds, NOTE_ECHO_DEFAULTS, scoreEcho } from "./prose-comparison";
import { maskSubjectNames, scanObservationScript } from "./voice-check";
import { ApiError } from "./api-error";

const NOTE_MIN_CHARS = 24;
const NOTE_MAX_CHARS = NOTE_MAX_LENGTH;

export function gateNoteText(text: unknown, subjectNames: readonly string[]): string {
  if (typeof text !== "string" || !text.trim()) {
    throw new ApiError("no_note", "A `note` (the finding's editorial line) is required", 400);
  }

  const trimmed = text.trim();

  if (trimmed.length < NOTE_MIN_CHARS) {
    throw new ApiError(
      "note_too_short",
      `The note is too short (${trimmed.length} < ${NOTE_MIN_CHARS} chars)`,
      422,
    );
  }

  if (trimmed.length > NOTE_MAX_CHARS) {
    throw new ApiError(
      "note_too_long",
      `The note is too long (${trimmed.length} > ${NOTE_MAX_CHARS} chars)`,
      422,
    );
  }

  const violations = scanObservationScript(maskSubjectNames(trimmed, subjectNames));

  if (violations.length > 0) {
    throw new ApiError(
      "voice_gate",
      `The note fails the voice gate: ${violations.map((violation) => violation.reason).join("; ")}`,
      422,
    );
  }

  return trimmed;
}

export type NoteNeighbor = { logId: string; note: string };

export type NoteEcho = {
  echoes: boolean;

  logId: string | null;

  note: string;

  overlap: number;

  phrase: string;
};

export function scoreNoteEcho(
  note: string,
  neighbors: readonly NoteNeighbor[],
  thresholds: EchoThresholds = NOTE_ECHO_DEFAULTS,
): NoteEcho {
  const echo = scoreEcho(
    note,
    neighbors.map((neighbor) => ({ logId: neighbor.logId, text: neighbor.note })),
    thresholds,
  );

  return {
    echoes: echo.echoes,
    logId: echo.logId,
    note: echo.text,
    overlap: echo.overlap,
    phrase: echo.phrase,
  };
}

export function noteEchoError(echo: NoteEcho): ApiError {
  const detail = echo.phrase
    ? `it lifts "${echo.phrase}" straight from ${echo.logId}`
    : `it reuses ${Math.round(echo.overlap * 100)}% of ${echo.logId}'s words`;

  return new ApiError(
    "note_echoes_neighbours",
    `The note echoes its sonic neighbourhood: ${detail}. The neighbours inform the note, they never template it — write a line that is this finding's own. It is held for the operator's eye, not thrown away.`,
    422,
  );
}
