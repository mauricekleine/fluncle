import { type TrackListItem } from "@fluncle/contracts";
import { type RadioSlotFetch } from "@/api/hooks";
import {
  radioBoundaryDecision,
  radioSkewSample,
  segmentMs,
  smoothSkew,
} from "@/lib/radio-schedule";

const RETRY_DELAY_MS = 8_000;

export type Playhead = {
  segmentStartServerMs: number;
  slotStartEpochMs: number;
  track: TrackListItem;
  next?: TrackListItem;
};

type RequestKind = "sync" | "refresh" | "poll";

export function createRadioController(
  fetchSlot: (signal: AbortSignal) => Promise<RadioSlotFetch>,
  play: (head: Playhead) => void,
  exhausted: () => void,
) {
  let head: (Playhead & { nextArrivedLate?: boolean }) | undefined;
  let skew = 0;
  let retryAt = 0;
  let pending: { controller: AbortController; kind: RequestKind } | undefined;

  const serverNow = () => Date.now() + skew;

  function cancel() {
    pending?.controller.abort();
    pending = undefined;
    retryAt = 0;
  }

  function stop() {
    cancel();
    head = undefined;
  }

  function start(next: Playhead, playFrom = next.segmentStartServerMs) {
    head = next;
    retryAt = 0;
    play({ ...next, segmentStartServerMs: playFrom });
  }

  async function load(kind: RequestKind) {
    const request = { controller: new AbortController(), kind };
    pending = request;

    try {
      const { receivedAt, sentAt, slot } = await fetchSlot(request.controller.signal);
      if (pending !== request) {
        return;
      }

      if (
        kind === "refresh" &&
        head &&
        slot.currentTrack.trackId === head.track.trackId &&
        slot.serverEpochMs < head.slotStartEpochMs + segmentMs(head.track.observationDurationMs)
      ) {
        head = {
          ...head,
          next: slot.nextTrack,
          nextArrivedLate:
            serverNow() >= head.segmentStartServerMs + segmentMs(head.track.observationDurationMs),
        };
        return;
      }

      skew = smoothSkew(skew, radioSkewSample(slot.serverEpochMs, sentAt, receivedAt));

      if (
        request.kind === "poll" &&
        (slot.currentTrack.trackId === head?.track.trackId ||
          slot.currentTrack.trackId === head?.next?.trackId)
      ) {
        return;
      }

      const live = {
        next: slot.nextTrack,
        segmentStartServerMs: serverNow() - slot.offsetMs,
        slotStartEpochMs: slot.serverEpochMs - slot.offsetMs,
        track: slot.currentTrack,
      };
      start(live);
    } catch {
      if (pending === request && request.kind === "sync") {
        retryAt = performance.now() + RETRY_DELAY_MS;
        exhausted();
      }
    } finally {
      if (pending === request) {
        pending = undefined;
      }
    }
  }

  function tune() {
    if (pending) {
      pending.kind = "sync";
      return;
    }
    return load("sync");
  }

  function retry() {
    cancel();
    return tune();
  }

  function tick() {
    if (!head) {
      return;
    }

    if (retryAt) {
      if (!pending && performance.now() >= retryAt) {
        return tune();
      }
      return;
    }

    const duration = segmentMs(head.track.observationDurationMs);
    const now = serverNow();
    const decision = radioBoundaryDecision(head.segmentStartServerMs, duration, now);

    if (decision === "hold") {
      return;
    }

    if (pending?.kind === "poll") {
      cancel();
    }

    const nextStart = head.segmentStartServerMs + duration;
    if (
      !pending &&
      head.next &&
      (decision === "advance" || head.nextArrivedLate) &&
      now >= nextStart &&
      now < nextStart + segmentMs(head.next.observationDurationMs)
    ) {
      start(
        {
          segmentStartServerMs: nextStart,
          slotStartEpochMs: head.slotStartEpochMs + duration,
          track: head.next,
        },
        head.nextArrivedLate ? now : nextStart,
      );
      return load("refresh");
    }

    return tune();
  }

  function poll() {
    if (head && !pending && !retryAt) {
      return load("poll");
    }
  }

  return { cancel, poll, retry, serverNow, stop, tick, tune };
}
