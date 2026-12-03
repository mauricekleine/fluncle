import { createClient } from "@libsql/client";
import { describe, expect, it } from "vitest";
import { LOCAL_DB_CONCURRENCY } from "../database-concurrency";
import {
  ANCHOR_MAX_ATTEMPTS,
  type AnchorEligibilityRow,
  anchorEligibilityClause,
  anchorRefusalReason,
  isAnchorableArtistCredit,
} from "./anchor-eligibility";

const ELIGIBLE: AnchorEligibilityRow = {
  artistsJson: '["Ashen Relay"]',
  dismissedAt: null,
  duplicateOfTrackId: null,
  durationMs: 240_000,
  spotifyAnchorAttempts: 0,
};

const CASES: [string, AnchorEligibilityRow][] = [
  ["eligible", ELIGIBLE],
  ["never attempted", { ...ELIGIBLE, spotifyAnchorAttempts: null }],
  ["one attempt short of the cap", { ...ELIGIBLE, spotifyAnchorAttempts: ANCHOR_MAX_ATTEMPTS - 1 }],
  ["at the attempt cap", { ...ELIGIBLE, spotifyAnchorAttempts: ANCHOR_MAX_ATTEMPTS }],
  ["dismissed", { ...ELIGIBLE, dismissedAt: "2026-11-01T00:00:00.000Z" }],
  ["a duplicate", { ...ELIGIBLE, duplicateOfTrackId: "track-original" }],
  ["zero duration", { ...ELIGIBLE, durationMs: 0 }],
  ["unknown duration", { ...ELIGIBLE, durationMs: null }],
  ["credited to Various Artists", { ...ELIGIBLE, artistsJson: '["Various Artists"]' }],
  ["credited to va in lower case", { ...ELIGIBLE, artistsJson: '["va"]' }],
  ["credited to [unknown]", { ...ELIGIBLE, artistsJson: '["[unknown]"]' }],
  ["VA alongside a real artist", { ...ELIGIBLE, artistsJson: '["VA","Ashen Relay"]' }],
];

describe("anchorRefusalReason", () => {
  it("passes an eligible track", () => {
    expect(anchorRefusalReason(ELIGIBLE)).toBeUndefined();
  });

  it.each([
    ["dismissed", { dismissedAt: "2026-11-01T00:00:00.000Z" }],
    ["duplicate", { duplicateOfTrackId: "track-original" }],
    ["no-duration", { durationMs: 0 }],
    ["no-duration", { durationMs: null }],
    ["attempt-cap-reached", { spotifyAnchorAttempts: ANCHOR_MAX_ATTEMPTS }],
    ["credit-not-an-identity", { artistsJson: '["Unknown Artist"]' }],
  ] as const)("refuses %s", (reason, patch) => {
    expect(anchorRefusalReason({ ...ELIGIBLE, ...patch })).toBe(reason);
  });

  it("names the first refusal when a track fails several checks", () => {
    expect(
      anchorRefusalReason({
        ...ELIGIBLE,
        dismissedAt: "2026-11-01T00:00:00.000Z",
        durationMs: 0,
        spotifyAnchorAttempts: ANCHOR_MAX_ATTEMPTS,
      }),
    ).toBe("dismissed");
  });
});

describe("isAnchorableArtistCredit", () => {
  it.each(['["Unknown Artist"]', '["various artists"]', '["VA"]', '["Traditional"]'])(
    "refuses the placeholder credit %s",
    (artistsJson) => {
      expect(isAnchorableArtistCredit(artistsJson)).toBe(false);
    },
  );

  it.each(['["Ashen Relay"]', '["VA","Ashen Relay"]', '["Vapour"]'])(
    "accepts the real credit %s",
    (artistsJson) => {
      expect(isAnchorableArtistCredit(artistsJson)).toBe(true);
    },
  );
});

describe("anchorEligibilityClause", () => {
  it("selects exactly the tracks anchorRefusalReason lets through", async () => {
    const db = createClient({ concurrency: LOCAL_DB_CONCURRENCY, url: ":memory:" });

    try {
      await db.execute(`create table tracks (
        id text primary key,
        artists_json text not null,
        dismissed_at text,
        duration_ms integer,
        duplicate_of_track_id text,
        spotify_anchor_attempts integer
      )`);

      for (const [id, row] of CASES) {
        await db.execute({
          args: [
            id,
            row.artistsJson ?? "",
            row.dismissedAt,
            row.durationMs,
            row.duplicateOfTrackId,
            row.spotifyAnchorAttempts,
          ],
          sql: "insert into tracks values (?, ?, ?, ?, ?, ?)",
        });
      }

      const clause = anchorEligibilityClause();
      const selected = await db.execute({
        args: clause.args,
        sql: `select id from tracks t where ${clause.sql} order by id`,
      });

      const expected = CASES.filter(([, row]) => anchorRefusalReason(row) === undefined)
        .map(([id]) => id)
        .sort();

      expect(selected.rows.map((row) => row.id as string)).toEqual(expected);
      expect(expected).toEqual([
        "VA alongside a real artist",
        "eligible",
        "never attempted",
        "one attempt short of the cap",
      ]);
    } finally {
      db.close();
    }
  });
});
