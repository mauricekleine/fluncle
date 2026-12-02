import { ORPCError } from "@orpc/server";
import { readCaptions } from "../captions";
import { adminAuth, operatorGuard } from "../orpc-auth";
import { getSocialMetricsBoard } from "../reach-board";
import { recordSocialMetrics } from "../social-metrics";
import {
  advancePublishQueue,
  capturePostUrls,
  pushAndRecordSocialPost,
  setPublishAdvancePaused,
} from "../publish-advance";
import {
  hasPostAwaitingUrl,
  listSocialPosts,
  type SocialStatusUpdate,
  updateSocialStatus,
} from "../social";
import { parseLimit, requireTrack, type Implementer, toFault } from "./_shared";

export function adminSocialHandlers(os: Implementer) {
  const listTrackSocialHandler = os.list_track_social.use(adminAuth).handler(async ({ input }) => {
    try {
      const idOrLogId = input.trackId;
      const track = await requireTrack(idOrLogId);

      const posts = await listSocialPosts(track.trackId);

      return { ok: true as const, posts, trackId: track.trackId };
    } catch (error) {
      throw toFault(error);
    }
  });

  const updateTrackSocialHandler = os.update_track_social
    .use(adminAuth)
    .use(operatorGuard)
    .handler(async ({ input }) => {
      try {
        const idOrLogId = input.trackId;
        const platform = input.platform;
        const status = input.status;

        if (status !== "scheduled" && status !== "published" && status !== "failed") {
          throw new ORPCError("BAD_REQUEST", {
            data: {
              apiCode: "bad_status",
              apiMessage: "status must be scheduled, published, or failed",
            },
            message: "status must be scheduled, published, or failed",
            status: 400,
          });
        }

        if (status === "published" && typeof input.url !== "string") {
          throw new ORPCError("BAD_REQUEST", {
            data: { apiCode: "url_required", apiMessage: "Publishing requires the post --url" },
            message: "Publishing requires the post --url",
            status: 400,
          });
        }

        const update: SocialStatusUpdate = { status };

        if (typeof input.url === "string") {
          update.url = input.url;
        }

        if (typeof input.scheduledFor === "string") {
          update.scheduledFor = input.scheduledFor;
        }

        const track = await requireTrack(idOrLogId);

        const updated = await updateSocialStatus(track.trackId, platform, update);

        if (!updated) {
          throw new ORPCError("NOT_FOUND", {
            data: {
              apiCode: "no_post",
              apiMessage: `No ${platform} post for this track; push a draft first`,
            },
            message: `No ${platform} post for this track; push a draft first`,
            status: 404,
          });
        }

        return { ok: true as const, platform, status, trackId: track.trackId };
      } catch (error) {
        throw toFault(error);
      }
    });

  const draftTrackSocialHandler = os.draft_track_social
    .use(adminAuth)
    .handler(async ({ context, input }) => {
      try {
        const idOrLogId = input.trackId;
        const platform = input.platform;

        if (platform !== "tiktok" && platform !== "youtube") {
          throw new ORPCError("BAD_REQUEST", {
            data: {
              apiCode: "unsupported_platform",
              apiMessage: `Unsupported platform: ${platform}`,
            },
            message: `Unsupported platform: ${platform}`,
            status: 400,
          });
        }

        if (platform === "youtube" && context.role !== "operator") {
          throw new ORPCError("FORBIDDEN", {
            data: { apiCode: "forbidden", apiMessage: "This action requires the operator role" },
            message: "This action requires the operator role",
            status: 403,
          });
        }

        if (platform === "youtube" && (await hasPostAwaitingUrl("youtube"))) {
          throw new ORPCError("CONFLICT", {
            data: {
              apiCode: "youtube_url_pending",
              apiMessage:
                "A YouTube post is still awaiting its URL — record it first, then push the next one.",
            },
            message: "A YouTube post is still awaiting its URL — record it first.",
            status: 409,
          });
        }

        const track = await requireTrack(idOrLogId);

        if (!track.logId) {
          throw new ORPCError("BAD_REQUEST", {
            data: {
              apiCode: "no_log_id",
              apiMessage:
                "Track has no Log ID; every video needs a coordinate. Backfill the ISRC/Log ID first.",
            },
            message: "Track has no Log ID; every video needs a coordinate.",
            status: 400,
          });
        }

        if (!track.videoUrl) {
          throw new ORPCError("BAD_REQUEST", {
            data: {
              apiCode: "no_video",
              apiMessage: "Track has no video; render + upload it first",
            },
            message: "Track has no video; render + upload it first",
            status: 400,
          });
        }

        const captions = await readCaptions([track.logId]);
        const rawCaption = captions[track.logId] ?? "";
        const { externalId, status } = await pushAndRecordSocialPost(
          {
            logId: track.logId,
            title: track.title,
            trackId: track.trackId,
            ...(track.videoSquaredAt ? { videoSquaredAt: track.videoSquaredAt } : {}),
          },
          platform,
          rawCaption,
        );

        return { externalId, ok: true as const, platform, status, trackId: track.trackId };
      } catch (error) {
        throw toFault(error);
      }
    });

  const capturePostUrlsHandler = os.capture_post_urls.use(adminAuth).handler(async ({ input }) => {
    try {
      const limit = parseLimit(typeof input.limit === "string" ? input.limit : undefined, 25, 100);
      const { captured, polled } = await capturePostUrls(limit);

      return { captured, ok: true as const, polled };
    } catch (error) {
      throw toFault(error);
    }
  });

  const recordSocialMetricsHandler = os.record_social_metrics.use(adminAuth).handler(async () => {
    try {
      const result = await recordSocialMetrics();

      return {
        budget: result.budget,
        configured: result.configured,
        day: result.day,
        eligible: result.eligible,
        failed: result.failed,
        inserted: result.inserted,
        missing: result.missing,
        ok: true as const,
        polled: result.polled,
        referrals: {
          arrivals: result.referrals.arrivals,
          configured: result.referrals.configured,
          total: result.referrals.total,
        },
        tiktok: {
          configured: result.tiktok.configured,
          failed: result.tiktok.failed,
          fetched: result.tiktok.fetched,
          inserted: result.tiktok.inserted,
          matched: result.tiktok.matched,
          skipped: result.tiktok.skipped,
        },
        youtube: {
          configured: result.youtube.configured,
          failed: result.youtube.failed,
          fetched: result.youtube.fetched,
          inserted: result.youtube.inserted,
          matched: result.youtube.matched,
          skipped: result.youtube.skipped,
        },
      };
    } catch (error) {
      throw toFault(error);
    }
  });

  const advancePublishQueueHandler = os.advance_publish_queue.use(adminAuth).handler(async () => {
    try {
      const { candidates, failed, held, paused, pushed } = await advancePublishQueue();

      return { candidates, failed, held, ok: true as const, paused, pushed };
    } catch (error) {
      throw toFault(error);
    }
  });

  const setPublishAdvanceHandler = os.set_publish_advance
    .use(adminAuth)
    .use(operatorGuard)
    .handler(async ({ input }) => {
      try {
        await setPublishAdvancePaused(input.paused);

        return { ok: true as const, paused: input.paused };
      } catch (error) {
        throw toFault(error);
      }
    });

  const getSocialMetricsHandler = os.get_social_metrics
    .use(adminAuth)
    .handler(async ({ input }) => {
      try {
        const parsed = input.windowDays ? Number.parseInt(input.windowDays, 10) : undefined;
        const windowDays = parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined;

        return await getSocialMetricsBoard(windowDays);
      } catch (error) {
        throw toFault(error);
      }
    });

  return {
    advance_publish_queue: advancePublishQueueHandler,
    capture_post_urls: capturePostUrlsHandler,
    draft_track_social: draftTrackSocialHandler,
    get_social_metrics: getSocialMetricsHandler,
    list_track_social: listTrackSocialHandler,
    record_social_metrics: recordSocialMetricsHandler,
    set_publish_advance: setPublishAdvanceHandler,
    update_track_social: updateTrackSocialHandler,
  };
}
