import { ORPCError } from "@orpc/server";
import { type TrackListItem } from "@fluncle/contracts";
import {
  type RadioScheduleEntry,
  resolveRadioSlot,
  segmentDurationMs,
  totalLoopDurationMs,
} from "../../radio-schedule";
import { isGalaxyMapFullyNamed } from "../galaxies-map";
import {
  getRadioEligibleTracks,
  getRadioScheduleAnchor,
  getRandomRadioTrack,
  getTrackByIdOrLogId,
  toPublicTrackListItem,
} from "../tracks";
import { apiFault, type Implementer } from "./_shared";

function gateGalaxy(track: TrackListItem, fullyNamed: boolean): TrackListItem {
  const publicTrack = toPublicTrackListItem(track);

  return fullyNamed ? publicTrack : { ...publicTrack, galaxy: undefined };
}

function hydratedMatchesEntry(
  entry: RadioScheduleEntry,
  track: TrackListItem | undefined,
): track is TrackListItem {
  if (!track) {
    return false;
  }

  if (track.observationDurationMs !== undefined) {
    const hydratedDuration = segmentDurationMs({
      logId: entry.logId,
      observationDurationMs: track.observationDurationMs,
      trackId: entry.trackId,
    });

    if (hydratedDuration !== segmentDurationMs(entry)) {
      return false;
    }
  }

  if (
    entry.observationGeneratedAt !== undefined &&
    entry.observationGeneratedAt !== null &&
    track.observationGeneratedAt !== undefined &&
    entry.observationGeneratedAt !== track.observationGeneratedAt
  ) {
    return false;
  }

  return true;
}

function formatNowPlaying(params: {
  activeEntries: readonly RadioScheduleEntry[];
  currentTrack: TrackListItem;
  fullyNamed: boolean;
  nextTrack: TrackListItem | undefined;
  offsetMs: number;
  responseEpochMs: number;
  scheduleVersion: string;
}) {
  return {
    nowPlaying: {
      currentTrack: gateGalaxy(params.currentTrack, params.fullyNamed),
      nextTrack:
        params.nextTrack && params.nextTrack.trackId !== params.currentTrack.trackId
          ? gateGalaxy(params.nextTrack, params.fullyNamed)
          : undefined,
      offsetMs: params.offsetMs,
      scheduleVersion: params.scheduleVersion,
      serverEpochMs: params.responseEpochMs,
      totalLoopDurationMs: totalLoopDurationMs(params.activeEntries),
      trackCount: params.activeEntries.length,
    },
    ok: true,
  } as const;
}

function patchEntriesWithHydrated(
  activeEntries: readonly RadioScheduleEntry[],
  currentId: string,
  currentTrack: TrackListItem,
  nextId: string,
  nextTrack: TrackListItem | undefined,
): RadioScheduleEntry[] {
  return activeEntries.map((entry) => {
    const matched =
      entry.trackId === currentId ? currentTrack : entry.trackId === nextId ? nextTrack : undefined;

    if (!matched || matched.observationDurationMs === undefined) {
      return entry;
    }

    return {
      ...entry,
      observationDurationMs: matched.observationDurationMs,
      observationGeneratedAt: matched.observationGeneratedAt ?? entry.observationGeneratedAt,
    };
  });
}

async function resolveReconciledNowPlaying(params: {
  activeEntries: readonly RadioScheduleEntry[];
  currentTrack: TrackListItem;
  fullyNamed: boolean;
  nextTrack: TrackListItem | undefined;
  notFound: () => ORPCError<string, unknown>;
  responseEpochMs: number;
  slotCurrentId: string;
  slotNextId: string;
}) {
  const patchedEntries = patchEntriesWithHydrated(
    params.activeEntries,
    params.slotCurrentId,
    params.currentTrack,
    params.slotNextId,
    params.nextTrack,
  );
  const anchor = await getRadioScheduleAnchor(patchedEntries, params.responseEpochMs);
  const activeEntries = anchor.entries ?? patchedEntries;
  const fallbackSlot = resolveRadioSlot(activeEntries, anchor.epochMs, params.responseEpochMs);

  if (!fallbackSlot) {
    throw params.notFound();
  }

  const fallbackCurrent =
    fallbackSlot.current.trackId === params.currentTrack.trackId
      ? params.currentTrack
      : await getTrackByIdOrLogId(fallbackSlot.current.trackId);

  if (!fallbackCurrent) {
    throw params.notFound();
  }

  const fallbackNext =
    fallbackSlot.next.trackId === fallbackCurrent.trackId
      ? fallbackCurrent
      : fallbackSlot.next.trackId === params.nextTrack?.trackId
        ? params.nextTrack
        : await getTrackByIdOrLogId(fallbackSlot.next.trackId);

  const effectiveDuration =
    fallbackCurrent.observationDurationMs !== undefined
      ? segmentDurationMs({
          logId: fallbackSlot.current.logId,
          observationDurationMs: fallbackCurrent.observationDurationMs,
          trackId: fallbackSlot.current.trackId,
        })
      : fallbackSlot.currentDurationMs;
  const safeOffsetMs = Math.min(fallbackSlot.offsetMs, Math.max(0, effectiveDuration - 1));

  return formatNowPlaying({
    activeEntries,
    currentTrack: fallbackCurrent,
    fullyNamed: params.fullyNamed,
    nextTrack: fallbackNext,
    offsetMs: safeOffsetMs,
    responseEpochMs: params.responseEpochMs,
    scheduleVersion: anchor.version,
  });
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
      let cachedFullyNamed: boolean | undefined;
      const getFullyNamed = async (): Promise<boolean> => {
        if (cachedFullyNamed === undefined) {
          cachedFullyNamed = await isGalaxyMapFullyNamed();
        }
        return cachedFullyNamed;
      };

      for (let attempt = 0; attempt < 2; attempt++) {
        const entries = await getRadioEligibleTracks();
        const nowMs = Date.now();
        let anchor = await getRadioScheduleAnchor(entries, nowMs);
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

        const loadSlotTracks = async (currentId: string, nextId: string) => {
          const [current, next] = await Promise.all([
            loadTrack(currentId),
            nextId === currentId ? Promise.resolve(undefined) : loadTrack(nextId),
          ]);
          return [current, nextId === currentId ? current : next] as const;
        };

        let [currentTrack, nextTrack] = await loadSlotTracks(
          slot.current.trackId,
          slot.next.trackId,
        );

        const fullyNamed = await getFullyNamed();
        const responseEpochMs = Math.max(nowMs, Date.now());
        let offsetMs = slot.offsetMs + (responseEpochMs - nowMs);

        if (offsetMs >= slot.currentDurationMs) {
          if (anchor.cutoverEpochMs !== undefined && responseEpochMs >= anchor.cutoverEpochMs) {
            anchor = await getRadioScheduleAnchor(entries, responseEpochMs);
            activeEntries = anchor.entries ?? entries;
          }

          const reResolved = resolveRadioSlot(activeEntries, anchor.epochMs, responseEpochMs);

          if (!reResolved) {
            throw notFound();
          }

          slot = reResolved;
          offsetMs = reResolved.offsetMs;
          [currentTrack, nextTrack] = await loadSlotTracks(
            reResolved.current.trackId,
            reResolved.next.trackId,
          );
        }

        const nextMatches =
          slot.next.trackId === slot.current.trackId || hydratedMatchesEntry(slot.next, nextTrack);

        if (!hydratedMatchesEntry(slot.current, currentTrack) || !nextMatches) {
          if (attempt === 0) {
            continue;
          }

          if (!currentTrack) {
            throw notFound();
          }

          return await resolveReconciledNowPlaying({
            activeEntries,
            currentTrack,
            fullyNamed,
            nextTrack,
            notFound,
            responseEpochMs,
            slotCurrentId: slot.current.trackId,
            slotNextId: slot.next.trackId,
          });
        }

        return formatNowPlaying({
          activeEntries,
          currentTrack,
          fullyNamed,
          nextTrack,
          offsetMs,
          responseEpochMs,
          scheduleVersion: anchor.version,
        });
      }

      throw notFound();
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
