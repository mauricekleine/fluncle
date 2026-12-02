import { PUBLISH_REQUIRED_ARTIFACTS, VIDEO_ARTIFACTS } from "@fluncle/contracts/video-bundle";
import { FOUND_BASE, trackMedia, videoAudioStripped, videoVersion } from "../media";
import { readCaptions } from "./captions";
import { getDb, typedRows } from "./db";
import { logEvent } from "./log";
import { captionForPlatform } from "./mentions";
import { postizSetReleaseId, pushTikTokDraft, pushYouTubeShort, resolveSocialUrl } from "./postiz";
import { getSetting, setSetting } from "./settings";
import {
  claimPost,
  countPushesSince,
  countTikTokInboxDrafts,
  hasPostAwaitingUrl,
  isUrlClaimedByOtherTrack,
  listPostsAwaitingUrl,
  recordPostUrl,
  updateSocialStatus,
  upsertPost,
} from "./social";

export const PUBLISH_ADVANCE_PAUSED_KEY = "publish_advance_paused";

export const ADVANCE_PLATFORMS = ["youtube", "tiktok"] as const;
export type AdvancePlatform = (typeof ADVANCE_PLATFORMS)[number];

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export const ADVANCE_SETTLE_MS = 6 * HOUR_MS;

export const ADVANCE_PER_TICK_CAP = 1;

export const ADVANCE_DAILY_PUSH_CAP = 4;

export const TIKTOK_INBOX_DRAFT_CAP = 5;

export const REQUIRED_BUNDLE_FILES = PUBLISH_REQUIRED_ARTIFACTS.map(
  (id) => VIDEO_ARTIFACTS[id].name,
);

export async function isPublishAdvancePaused(): Promise<boolean> {
  return (await getSetting(PUBLISH_ADVANCE_PAUSED_KEY)) !== "false";
}

export async function setPublishAdvancePaused(paused: boolean): Promise<void> {
  await setSetting(PUBLISH_ADVANCE_PAUSED_KEY, paused ? "true" : "false");
}

export type AdvanceCandidate = {
  logId: string;
  pending: AdvancePlatform[];
  title: string;
  trackId: string;
  videoSquaredAt: string;
};

type CandidateRow = {
  log_id: string;
  title: string;
  tiktok_posted: number;
  track_id: string;
  video_squared_at: string;
  youtube_posted: number;
};

export async function advanceCandidates(options: {
  limit: number;
  nowMs: number;
}): Promise<AdvanceCandidate[]> {
  if (options.limit <= 0) {
    return [];
  }

  const cutoff = new Date(options.nowMs - ADVANCE_SETTLE_MS).toISOString();
  const db = await getDb();
  const result = await db.execute({
    args: [cutoff, options.limit],
    sql: `select t.track_id, t.log_id, t.title, t.video_squared_at,
                 (yt.track_id is not null) as youtube_posted,
                 (tk.track_id is not null) as tiktok_posted
          from (findings join tracks on tracks.track_id = findings.track_id) t
          left join social_posts yt on yt.track_id = t.track_id and yt.platform = 'youtube'
          left join social_posts tk on tk.track_id = t.track_id and tk.platform = 'tiktok'
          where t.log_id is not null
            and t.video_url is not null
            and t.video_squared_at is not null
            and t.video_squared_at <= ?
            and (yt.track_id is null or tk.track_id is null)
          order by t.video_squared_at asc
          limit ?`,
  });

  return typedRows<CandidateRow>(result.rows).map((row) => {
    const pending: AdvancePlatform[] = [];

    if (!row.youtube_posted) {
      pending.push("youtube");
    }

    if (!row.tiktok_posted) {
      pending.push("tiktok");
    }

    return {
      logId: row.log_id,
      pending,
      title: row.title,
      trackId: row.track_id,
      videoSquaredAt: row.video_squared_at,
    };
  });
}

export async function bundleGaps(logId: string, fetchFn: typeof fetch = fetch): Promise<string[]> {
  const results = await Promise.all(
    REQUIRED_BUNDLE_FILES.map(async (file): Promise<string | undefined> => {
      try {
        const response = await fetchFn(`${FOUND_BASE}/${encodeURIComponent(logId)}/${file}`, {
          method: "HEAD",
        });

        return response.ok ? undefined : file;
      } catch {
        return file;
      }
    }),
  );

  return results.filter((file): file is string => typeof file === "string");
}

export type AdvanceHold =
  | "bundle_incomplete"
  | "daily_cap"
  | "no_caption"
  | "tiktok_inbox_full"
  | "youtube_url_pending";

export type AdvancePush = {
  externalId: string;
  logId: string;
  platform: AdvancePlatform;
  status: "draft" | "published";
  trackId: string;
};

export type AdvanceHeld = {
  missing?: string[];
  platform: AdvancePlatform;
  reason: AdvanceHold;
  trackId: string;
};

type PushTarget = {
  logId: string;
  title: string;
  trackId: string;

  videoSquaredAt?: string;
};

async function pushToPlatform(
  target: PushTarget,
  platform: AdvancePlatform,
  caption: string,
): Promise<{ postId: string; status: "draft" | "published" }> {
  const media = trackMedia(target.logId);
  const social = target.videoSquaredAt ? media.socialVideoUrl : media.videoUrl;

  if (platform === "tiktok") {
    const silent = target.videoSquaredAt
      ? videoAudioStripped(social, videoVersion(target.videoSquaredAt))
      : social.replace(/footage\.mp4$/, "footage-silent.mp4");
    const { postId } = await pushTikTokDraft({ caption, videoUrl: silent });

    return { postId, status: "draft" };
  }

  const { postId } = await pushYouTubeShort({
    description: caption,
    title: target.title,
    videoUrl: social,
  });

  return { postId, status: "published" };
}

async function linkYouTubeUrl(trackId: string, postId: string): Promise<void> {
  const resolved = await resolveSocialUrl(postId, "youtube");

  if (resolved) {
    await recordPostUrl(trackId, "youtube", resolved.url);
    await postizSetReleaseId(postId, resolved.nativeId);
  }
}

export async function pushAndRecordSocialPost(
  target: PushTarget,
  platform: AdvancePlatform,
  rawCaption: string,
): Promise<AdvancePush> {
  const caption = await captionForPlatform(target.trackId, platform, rawCaption);
  const { postId, status } = await pushToPlatform(target, platform, caption);
  await upsertPost(target.trackId, platform, status, postId);

  if (platform === "youtube") {
    await linkYouTubeUrl(target.trackId, postId);
  }

  return { externalId: postId, logId: target.logId, platform, status, trackId: target.trackId };
}

export async function capturePostUrls(limit: number) {
  const pending = await listPostsAwaitingUrl(limit);

  const captured: Array<{ platform: string; trackId: string; url: string }> = [];
  let polled = 0;

  for (const post of pending) {
    polled += 1;

    const resolved = await resolveSocialUrl(post.externalId, post.platform);

    if (!resolved) {
      continue;
    }

    if (await isUrlClaimedByOtherTrack(resolved.url, post.trackId)) {
      continue;
    }

    const recorded = await recordPostUrl(post.trackId, post.platform, resolved.url);

    if (!recorded) {
      continue;
    }

    await postizSetReleaseId(post.externalId, resolved.nativeId);

    if (post.platform === "tiktok" && post.status === "draft") {
      await updateSocialStatus(post.trackId, post.platform, {
        status: "published",
        url: resolved.url,
      });
    }

    captured.push({ platform: post.platform, trackId: post.trackId, url: resolved.url });
  }

  return { captured, polled };
}

export async function advancePublishQueue() {
  if (await isPublishAdvancePaused()) {
    return {
      candidates: 0,
      failed: [],
      held: [],
      paused: true,
      pushed: [],
    };
  }

  const now = Date.now();

  const candidates = await advanceCandidates({ limit: ADVANCE_PER_TICK_CAP, nowMs: now });

  const recent = await countPushesSince(new Date(now - DAY_MS).toISOString());
  let budget = Math.max(0, ADVANCE_DAILY_PUSH_CAP - recent);

  const pushed: AdvancePush[] = [];
  const held: AdvanceHeld[] = [];
  const failed: Array<{ platform: AdvancePlatform; trackId: string }> = [];
  const hold = (
    platform: AdvancePlatform,
    reason: AdvanceHeld["reason"],
    trackId: string,
    missing?: string[],
  ) => held.push({ platform, reason, trackId, ...(missing ? { missing } : {}) });

  for (const candidate of candidates) {
    const missing = await bundleGaps(candidate.logId);

    if (missing.length > 0) {
      for (const platform of candidate.pending) {
        hold(platform, "bundle_incomplete", candidate.trackId, missing);
      }

      continue;
    }

    const captions = await readCaptions([candidate.logId]);
    const rawCaption = captions[candidate.logId] ?? "";

    if (!rawCaption) {
      for (const platform of candidate.pending) {
        hold(platform, "no_caption", candidate.trackId);
      }

      continue;
    }

    for (const platform of candidate.pending) {
      if (budget <= 0) {
        hold(platform, "daily_cap", candidate.trackId);
        continue;
      }

      if (platform === "youtube" && (await hasPostAwaitingUrl("youtube"))) {
        hold(platform, "youtube_url_pending", candidate.trackId);
        continue;
      }

      if (platform === "tiktok" && (await countTikTokInboxDrafts()) >= TIKTOK_INBOX_DRAFT_CAP) {
        hold(platform, "tiktok_inbox_full", candidate.trackId);
        continue;
      }

      if (!(await claimPost(candidate.trackId, platform))) {
        continue;
      }

      budget -= 1;

      try {
        pushed.push(await pushAndRecordSocialPost(candidate, platform, rawCaption));
      } catch (error) {
        logEvent("warn", "publish-advance.push-failed", {
          error,
          logId: candidate.logId,
          platform,
        });
        failed.push({ platform, trackId: candidate.trackId });
      }
    }
  }

  return {
    candidates: candidates.length,
    failed,
    held,
    paused: false,
    pushed,
  };
}
