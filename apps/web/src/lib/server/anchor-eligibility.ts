export const ANCHOR_REASK_AFTER_DAYS = 14;

export const ANCHOR_MAX_ATTEMPTS = 6;

const UNANCHORABLE_ARTIST_CREDITS = [
  "Unknown Artist",
  "Various Artists",
  "VA",
  "Unknown",
  "[unknown]",
  "traditional",
];

const UNANCHORABLE_ARTISTS_JSON = UNANCHORABLE_ARTIST_CREDITS.map((name) =>
  JSON.stringify([name]).toLowerCase(),
);

export function isAnchorableArtistCredit(artistsJson: string): boolean {
  return !UNANCHORABLE_ARTISTS_JSON.includes(artistsJson.toLowerCase());
}

export type AnchorRefusalReason =
  | "attempt-cap-reached"
  | "credit-not-an-identity"
  | "dismissed"
  | "duplicate"
  | "no-duration";

export function anchorEligibilityClause(): { args: string[]; sql: string } {
  const unanchorable = UNANCHORABLE_ARTISTS_JSON.map(() => "?").join(", ");

  return {
    args: [...UNANCHORABLE_ARTISTS_JSON],

    sql: `t.duration_ms > 0
            and t.dismissed_at is null
            and t.duplicate_of_track_id is null
            and coalesce(t.spotify_anchor_attempts, 0) < ${ANCHOR_MAX_ATTEMPTS}
            and lower(t.artists_json) not in (${unanchorable})`,
  };
}

export type AnchorEligibilityRow = {
  artistsJson: null | string;
  dismissedAt: null | string;
  durationMs: null | number;
  duplicateOfTrackId: null | string;
  spotifyAnchorAttempts: null | number;
};

export function anchorRefusalReason(row: AnchorEligibilityRow): AnchorRefusalReason | undefined {
  if (row.dismissedAt !== null) {
    return "dismissed";
  }

  if (row.duplicateOfTrackId !== null) {
    return "duplicate";
  }

  if (!(Number(row.durationMs ?? 0) > 0)) {
    return "no-duration";
  }

  if ((row.spotifyAnchorAttempts ?? 0) >= ANCHOR_MAX_ATTEMPTS) {
    return "attempt-cap-reached";
  }

  if (!isAnchorableArtistCredit(row.artistsJson ?? "")) {
    return "credit-not-an-identity";
  }

  return undefined;
}

export const ANCHOR_RULED_OUT_LABEL_CLAUSE = `(t.label_id is null
              or t.label_id not in (select id from labels where seed_state = 'disabled'))`;
