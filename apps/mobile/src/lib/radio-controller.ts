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
  track: TrackListItem;
  next?: TrackListItem;
};

type RequestKind = "sync" | "refresh" | "poll";

export function createRadioController(
  fetchSlot: (signal: AbortSignal) => Promise<RadioSlotFetch>,
  play: (head: Playhead) => void,
  exhausted: () => void,
) {
  let head: Playhead | undefined;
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

  function start(next: Playhead) {
    head = next;
    retryAt = 0;
    play(next);
  }

  async function load(kind: RequestKind) {
    const request = { controller: new AbortController(), kind };
    pending = request;

    try {
      const { receivedAt, sentAt, slot } = await fetchSlot(request.controller.signal);
      if (pending !== request) {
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
        track: slot.currentTrack,
      };
      if (request.kind === "refresh" && slot.currentTrack.trackId === head?.track.trackId) {
        head = live;
        return;
      }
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

  function tick() {
    if (!head) {
      return;
    }

    const duration = segmentMs(head.track.observationDurationMs);
    const decision = radioBoundaryDecision(head.segmentStartServerMs, duration, serverNow());

    if (decision === "hold") {
      return;
    }

    if (pending?.kind === "poll") {
      cancel();
    }

    if (!pending && decision === "advance" && head.next) {
      start({
        segmentStartServerMs: head.segmentStartServerMs + duration,
        track: head.next,
      });
      return load("refresh");
    }

    if (performance.now() >= retryAt) {
      return tune();
    }
  }

  function poll() {
    if (head && !pending && !retryAt) {
      return load("poll");
    }
  }

  return { cancel, poll, serverNow, stop, tick, tune };
}
