import { type ClipDTO } from "@fluncle/contracts/orpc";
import { type ClipTrackInput, resolveClipTracks } from "@fluncle/contracts/util";
import { type Transaction } from "@libsql/client";
import { ApiError } from "./api-error";
import { getDb, typedRows } from "./db";

export type BuiltClipCaption = {
  builtCaption: string;

  caption?: string;
  clipId: string;

  coordinates: string[];
};

type CaptionRecording = {
  durationMs: number;
  logId: string | null;
  members: ClipTrackInput[];
};

type CaptionCue = {
  artists_text: string | null;
  log_id: string | null;
  recording_id: string;
  start_ms: number | null;
  title_text: string | null;
};

export async function loadCaptionRecordings(
  db: Pick<Transaction, "execute">,
  clips: ClipDTO[],
): Promise<Map<string, CaptionRecording>> {
  const ids = [...new Set(clips.flatMap((clip) => (clip.recordingId ? [clip.recordingId] : [])))];
  const recordings = new Map<string, CaptionRecording>();
  if (!ids.length) {
    return recordings;
  }

  const result = await db.execute({
    args: ids,
    sql: `select r.id, r.duration_ms,
                 (select m.log_id from mixtapes m where m.recording_id = r.id limit 1) as log_id
          from recordings r where r.id in (${ids.map(() => "?").join(", ")})`,
  });
  const unminted: string[] = [];
  for (const row of typedRows<{ duration_ms: number | null; id: string; log_id: string | null }>(
    result.rows,
  )) {
    recordings.set(row.id, { durationMs: row.duration_ms ?? 0, logId: row.log_id, members: [] });
    if (!row.log_id) {
      unminted.push(row.id);
    }
  }

  if (unminted.length) {
    const cues = await db.execute({
      args: unminted,
      sql: `select c.recording_id, c.artists_text, c.title_text, c.start_ms, f.log_id
            from recording_cues c left join findings f on f.track_id = c.finding_id
            where c.recording_id in (${unminted.map(() => "?").join(", ")})
            order by c.recording_id, c.position`,
    });
    for (const cue of typedRows<CaptionCue>(cues.rows)) {
      recordings.get(cue.recording_id)?.members.push({
        artists: cue.artists_text ? cue.artists_text.split(", ") : [],
        logId: cue.log_id ?? undefined,
        startMs: cue.start_ms ?? undefined,
        title: cue.title_text ?? "",
      });
    }
  }

  return recordings;
}

type ClipCredit = {
  coordinates: string[];

  trackLines: string[];
};

const NO_CREDIT: ClipCredit = { coordinates: [], trackLines: [] };

function clipCredit(clip: ClipDTO, recording: CaptionRecording | undefined): ClipCredit {
  if (recording) {
    if (recording.logId) {
      return { coordinates: [`fluncle://${recording.logId}`], trackLines: [] };
    }

    const resolved = resolveClipTracks({
      inMs: clip.inMs,
      members: recording.members,
      outMs: clip.outMs,
      setDurationMs: recording.durationMs,
    });

    const seenLogIds = new Set<string>();
    const coordinates: string[] = [];

    for (const track of resolved) {
      if (track.logId && !seenLogIds.has(track.logId)) {
        seenLogIds.add(track.logId);
        coordinates.push(`fluncle://${track.logId}`);
      }
    }

    if (coordinates.length > 0) {
      return { coordinates, trackLines: [] };
    }

    const seenLabels = new Set<string>();
    const trackLines: string[] = [];

    for (const track of resolved) {
      if (track.label && !seenLabels.has(track.label)) {
        seenLabels.add(track.label);
        trackLines.push(track.label);
      }
    }

    return { coordinates, trackLines };
  }

  return NO_CREDIT;
}

function composeCaption(caption: string | undefined, credit: ClipCredit): string {
  const clean = caption?.trim() ?? "";
  const lines = [...credit.coordinates, ...credit.trackLines].join("\n");

  if (!lines) {
    return clean;
  }

  return clean ? `${clean}\n\n${lines}` : lines;
}

export function captionForClip(
  clip: ClipDTO,
  recording: CaptionRecording | undefined,
): BuiltClipCaption {
  const credit = clipCredit(clip, recording);

  return {
    builtCaption: composeCaption(clip.caption, credit),
    caption: clip.caption,
    clipId: clip.id,
    coordinates: credit.coordinates,
  };
}

export async function buildCaptionForClip(clip: ClipDTO): Promise<BuiltClipCaption> {
  if (!clip.recordingId) {
    return captionForClip(clip, undefined);
  }
  const recordings = await loadCaptionRecordings(await getDb(), [clip]);
  const recording = recordings.get(clip.recordingId);
  if (!recording) {
    throw new ApiError("recording_not_found", "Recording not found", 404);
  }
  return captionForClip(clip, recording);
}
