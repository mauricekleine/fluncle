import { readCatalogueCaptureSpend } from "../../src/lib/server/capture-budget";
import { listCatalogueTracks } from "../../src/lib/server/catalogue";
import { getDb } from "../../src/lib/server/db";
import {
  claimDueWork,
  countDueWorkNow,
  listReadyDueWork,
  listServableDueWork,
} from "../../src/lib/server/due-work";
import { listFollowDigestReleases } from "../../src/lib/server/follow-digest";
import { repairRankableArtistsForTrackStatement } from "../../src/lib/server/hub-counts";
import { listTrackWork } from "../../src/lib/server/track-work";
import { path, type PlanAccess, type PlanRead, seek } from "./plan";

const WORK_KIND = "apple-catalogue";
const growingTables = [
  "artist_tracks",
  "artists",
  "ct",
  "due_work",
  "existing_claim",
  "f",
  "marker",
  "ready",
  "scheduled_due",
  "t",
  "track_artists",
  "tracks",
];

const sorted = (...accessPaths: PlanAccess[]) => ({
  accessPaths,
  forbidTempSort: true,
  growingTables,
});
const readyPath = path("due_work_ready_idx", "work_kind", "state");
const scheduledPath = path("due_work_scheduled_idx", "work_kind", "state");
const findingSeek = seek("f", [path("sqlite_autoindex_findings_1", "track_id")]);

export const worklistReads: readonly PlanRead[] = [
  ...(["unasked", "prior"] as const).map((paidMode): PlanRead => ({
    id: `anchor.${paidMode}`,
    policy: sorted(
      seek("t", [
        path(
          paidMode === "prior" ? "tracks_anchor_prior_order_idx" : "tracks_anchor_order_idx",
          "has_isrc",
        ),
      ]),
      findingSeek,
    ),
    read: () => listTrackWork({ kind: "anchor", limit: 10, paidMode, scope: "catalogue" }),
  })),
  {
    id: "due-work.ready",
    policy: sorted(seek("due_work", [readyPath])),
    read: async () => listReadyDueWork(await getDb(), WORK_KIND),
  },
  {
    id: "due-work.servable",
    policy: sorted(
      seek("ready", [readyPath]),
      seek("marker", [
        path("sqlite_autoindex_due_work_1", "work_kind", "subject_type", "subject_id"),
      ]),
      seek("t", [path("sqlite_autoindex_tracks_1", "track_id")]),
    ),
    read: async () => listServableDueWork(await getDb(), WORK_KIND, { requireTrack: true }),
  },
  {
    id: "due-work.count",
    policy: sorted(seek("due_work", [readyPath, scheduledPath])),
    read: async () => countDueWorkNow(await getDb(), WORK_KIND),
  },
  {
    id: "due-work.claim",
    policy: {
      accessPaths: [
        seek("due_work", [
          readyPath,
          scheduledPath,
          path("due_work_lease_idx", "state"),
          path("due_work_claim_idx", "work_kind", "state", "claimed_by", "claim_token"),
          path("sqlite_autoindex_due_work_1", "work_kind", "subject_type", "subject_id"),
        ]),
      ],
      growingTables,
    },
    read: async () =>
      claimDueWork(await getDb(), WORK_KIND, { claimedBy: "plan-check", leaseMs: 60_000 }),
  },
  {
    id: "catalogue.ear",
    policy: sorted(seek("ct", [path("tracks_catalogue_ear_idx", "is_catalogue", "dismissed_at")])),
    read: () => listCatalogueTracks("ear"),
  },
  {
    id: "catalogue.capture",
    policy: sorted(
      seek("ct", [path("tracks_catalogue_capture_idx", "is_catalogue", "dismissed_at")]),
    ),
    read: () => listCatalogueTracks("capture"),
  },
  {
    id: "capture.spend",
    policy: sorted(seek("t", [path("tracks_source_audio_attempted_at_idx")]), findingSeek),
    read: () => readCatalogueCaptureSpend(),
  },
  {
    id: "follow-digest.releases",
    policy: {
      accessPaths: [
        seek("user_watches", [path("user_watches_user_created_idx", "user_id")]),
        seek("recent", [path("tracks_release_date_track_id_idx")]),
        seek("ta", [path("sqlite_autoindex_track_artists_1", "track_id")]),
        seek("w", [path("user_watches_user_kind_entity_idx", "user_id", "kind", "entity_id")]),
        seek("t", [path("tracks_label_cover_idx", "label_id")]),
        seek("tracks", [path("sqlite_autoindex_tracks_1", "track_id")]),
      ],
      growingTables: [
        ...growingTables,
        "user_watches",
        "recent",
        "ta",
        "w",
        "a",
        "l",
        "unlisted_artist",
        "unlisted_rule",
        "findings",
        "albums",
      ],
    },
    read: () => listFollowDigestReleases("synthetic-user", "2026-03-01", "2026-03-29"),
  },
  {
    id: "rankable-artists.repair",
    policy: sorted(
      seek("track_artists", [path("sqlite_autoindex_track_artists_1", "track_id")]),
      seek("artist_tracks", [path("track_artists_artist_id_idx", "artist_id")]),
      seek("tracks", [path("sqlite_autoindex_tracks_1", "track_id")]),
      seek("artists", [path("sqlite_autoindex_artists_1", "id")]),
    ),
    read: async () =>
      (await getDb()).execute(repairRankableArtistsForTrackStatement("synthetic-track")),
  },
];
