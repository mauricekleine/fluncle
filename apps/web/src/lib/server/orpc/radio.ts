import { ORPCError } from "@orpc/server";
import { type TrackListItem } from "@fluncle/contracts";
import { resolveRadioSlot, totalLoopDurationMs } from "../../radio-schedule";
import { isGalaxyMapFullyNamed } from "../galaxies-map";
import {
  getRadioEligibleTracks,
  getRadioScheduleAnchor,
  getRadioScheduleFingerprint,
  getRandomRadioTrack,
  getTrackByIdOrLogId,
  toPublicTrackListItem,
} from "../tracks";
import { apiFault, type Implementer } from "./_shared";

function gateGalaxy(track: TrackListItem, fullyNamed: boolean): TrackListItem {
  const publicTrack = toPublicTrackListItem(track);

  return fullyNamed ? publicTrack : { ...publicTrack, galaxy: undefined };
}

export function radioHandlers(os: Implementer) {
  const getRandomRadioTrackHandler = os.get_random_radio_track.handler(async () => {
    try {
      const track = await getRandomRadioTrack();

      if (!track) {
        throw new ORPCError("NOT_FOUND", {
          data: { apiCode: "track_not_found", apiMessage: "No radio-eligible tracks found" },
          message: "No radio-eligible tracks found",
        });
      }

      return { ok: true, track: gateGalaxy(track, await isGalaxyMapFullyNamed()) } as const;
    } catch (error) {
      if (error instanceof ORPCError) {
        throw error;
      }

      throw apiFault(error);
    }
  });

  const notFound = () =>
    new ORPCError("NOT_FOUND", {
      data: { apiCode: "track_not_found", apiMessage: "No radio-eligible tracks found" },
      message: "No radio-eligible tracks found",
    });

  const getRadioNowPlayingHandler = os.get_radio_now_playing.handler(async () => {
    try {
      const entries = await getRadioEligibleTracks();
      const version = await getRadioScheduleFingerprint();
      const nowMs = Date.now();
      let anchor = await getRadioScheduleAnchor(version, entries, nowMs);
      let activeEntries = anchor.entries ?? entries;
      let slot = resolveRadioSlot(activeEntries, anchor.epochMs, nowMs);

      if (!slot) {
        throw notFound();
      }

      const hydrated = new Map<string, TrackListItem | undefined>();
      const loadTrack = async (trackId: string): Promise<TrackListItem | undefined> => {
        if (!hydrated.has(trackId)) {
          hydrated.set(trackId, await getTrackByIdOrLogId(trackId));
        }
        return hydrated.get(trackId);
      };

      const [initialCurrent, initialNext] = await Promise.all([
        getTrackByIdOrLogId(slot.current.trackId),
        getTrackByIdOrLogId(slot.next.trackId),
      ]);
      hydrated.set(slot.current.trackId, initialCurrent);
      hydrated.set(slot.next.trackId, initialNext);

      const fullyNamed = await isGalaxyMapFullyNamed();
      const responseEpochMs = Math.max(nowMs, Date.now());
      const elapsedSinceResolveMs = responseEpochMs - nowMs;
      let offsetMs = slot.offsetMs + elapsedSinceResolveMs;
      let currentTrack = initialCurrent;
      let nextTrack = initialNext;

      if (offsetMs >= slot.currentDurationMs) {
        if (anchor.cutoverEpochMs !== undefined && responseEpochMs >= anchor.cutoverEpochMs) {
          anchor = await getRadioScheduleAnchor(version, entries, responseEpochMs);
          activeEntries = anchor.entries ?? entries;
        }

        const reResolved = resolveRadioSlot(activeEntries, anchor.epochMs, responseEpochMs);

        if (!reResolved) {
          throw notFound();
        }

        slot = reResolved;
        offsetMs = reResolved.offsetMs;
        [currentTrack, nextTrack] = await Promise.all([
          loadTrack(reResolved.current.trackId),
          loadTrack(reResolved.next.trackId),
        ]);
      }

      if (!currentTrack) {
        throw notFound();
      }

      const loopMs = totalLoopDurationMs(activeEntries);

      return {
        nowPlaying: {
          currentTrack: gateGalaxy(currentTrack, fullyNamed),

          nextTrack:
            nextTrack && nextTrack.trackId !== currentTrack.trackId
              ? gateGalaxy(nextTrack, fullyNamed)
              : undefined,
          offsetMs,
          scheduleVersion: anchor.version,
          serverEpochMs: responseEpochMs,
          totalLoopDurationMs: loopMs,
          trackCount: activeEntries.length,
        },
        ok: true,
      } as const;
    } catch (error) {
      if (error instanceof ORPCError) {
        throw error;
      }

      throw apiFault(error);
    }
  });

  return {
    get_radio_now_playing: getRadioNowPlayingHandler,
    get_random_radio_track: getRandomRadioTrackHandler,
  };
}
