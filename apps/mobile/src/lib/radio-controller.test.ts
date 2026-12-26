import { type TrackListItem } from "@fluncle/contracts";
import { type RadioSlotFetch } from "@/api/hooks";
import { createRadioController } from "@/lib/radio-controller";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function track(trackId: string): TrackListItem {
  return {
    addedAt: "2026-06-21T10:00:00.000Z",
    addedToSpotify: true,
    artists: ["Tester"],
    durationMs: 200_000,
    enrichmentStatus: "done",
    observationDurationMs: 12_000,
    postedToTelegram: false,
    spotifyUrl: "https://open.spotify.com/track/abc",
    title: trackId,
    trackId,
  };
}

let now = 0;
function sample(id: string, next?: string): RadioSlotFetch {
  return {
    receivedAt: now,
    sentAt: now,
    slot: {
      currentTrack: track(id),
      nextTrack: next ? track(next) : undefined,
      offsetMs: 11_400,
      scheduleVersion: "1",
      serverEpochMs: now,
      totalLoopDurationMs: next ? 24_000 : 12_000,
      trackCount: next ? 2 : 1,
    },
  };
}

const wallClock = Date.now;
const monotonicClock = Object.getOwnPropertyDescriptors(performance).now;
try {
  Date.now = () => now;
  performance.now = () => now;

  const plays: string[] = [];
  let errors = 0;
  let calls = 0;
  let respond = async () => sample("a", "b");
  const radio = createRadioController(
    () => {
      calls++;
      return respond();
    },
    (head) => plays.push(head.track.trackId),
    () => errors++,
  );

  await radio.tune();
  respond = async () => {
    throw new Error("unavailable");
  };

  now = 1000;
  await radio.tick();
  assertEqual(plays.join(), "a,b", "the buffered track starts despite the failed refresh");
  assertEqual(errors, 0, "a failed refresh leaves playback visible");

  for (; now <= 36_000; now += 250) {
    await radio.tick();
  }
  assertEqual(
    calls,
    5,
    "one join, one refresh and three failed handoffs across advance and resync",
  );
  assertEqual(errors, 3, "handoff failures surface to the listener");

  respond = async () => sample("live");
  for (; now <= 45_000; now += 250) {
    await radio.tick();
    if (plays.at(-1) === "live") {
      break;
    }
  }
  assertEqual(plays.join(), "a,b,live", "automatic recovery needs no connectivity event");

  const slowReply = Promise.withResolvers<RadioSlotFetch>();
  respond = () => slowReply.promise;
  now += 1000;
  const slow = radio.tick();
  now += 11_500;
  void radio.tick();
  void radio.poll();
  void radio.tune();
  assertEqual(calls, 7, "slow handoffs survive ticks, polls and repeated syncs without overlap");
  slowReply.resolve(sample("slow"));
  await slow;
  assertEqual(plays.at(-1), "slow", "a healthy slow response still plays");

  now += 1000;
  const lateReply = Promise.withResolvers<RadioSlotFetch>();
  respond = () => lateReply.promise;
  const late = radio.tick();
  radio.stop();
  respond = async () => sample("restart");
  await radio.tune();
  lateReply.resolve(sample("stale"));
  await late;
  assertEqual(plays.at(-1), "restart", "a stopped session cannot replace the new playhead");

  respond = async () => {
    throw new Error("network down");
  };
  now += 1000;
  await radio.tick();
  assertEqual(errors, 4, "a single-track boundary failure surfaces");
  respond = async () => sample("manual");
  await radio.tune();
  assertEqual(plays.at(-1), "manual", "explicit retry bypasses the wait");

  respond = async () => sample("a", "b");
  await radio.tune();
  const refresh = Promise.withResolvers<RadioSlotFetch>();
  respond = () => refresh.promise;
  now += 1000;
  const handoff = radio.tick();
  const playCount = plays.length;
  now += 11_300;
  refresh.resolve(sample("b", "c"));
  await handoff;
  assertEqual(plays.length, playCount, "a late refresh cannot restart a buffered track");
  now += 1000;
  respond = async () => sample("c");
  await radio.tick();
  assertEqual(plays.at(-1), "c", "the next handoff still follows the live clock");

  now = 100_000;
  respond = async () => sample("first", "second");
  await radio.tune();
  now += 1000;
  const stamped = { ...sample("second", "third"), receivedAt: now + 5000 };
  stamped.slot.offsetMs = 400;
  respond = async () => {
    now += 5000;
    return stamped;
  };
  await radio.tick();
  now = 113_000;
  respond = async () => sample("third");
  await radio.tick();
  assertEqual(plays.at(-1), "third", "response transit must not extend buffered playback");

  for (const repeated of [false, true]) {
    const sequence: string[] = [];
    const reply = Promise.withResolvers<RadioSlotFetch>();
    now = 200_000;
    respond = async () => sample("one", "two");
    const loop = createRadioController(
      () => respond(),
      (head) => sequence.push(head.track.trackId),
      () => errors++,
    );
    await loop.tune();
    now += 1000;
    respond = () => reply.promise;
    const pending = loop.tick();
    const sentAt = now;
    now += repeated ? 24_000 : 13_000;
    void loop.tick();
    const result = sample("two", "one");
    result.sentAt = sentAt;
    result.slot.serverEpochMs = repeated ? now : sentAt;
    result.slot.offsetMs = 400;
    reply.resolve(result);
    await pending;
    if (repeated) {
      assertEqual(sequence.join(), "one,two,two", "a new loop can play the same track ID");
    } else {
      assertEqual(sequence.join(), "one,two", "an expired refresh cannot replay its segment");
      respond = async () => {
        throw new Error("unavailable");
      };
      await loop.tick();
      assertEqual(sequence.join(), "one,two,one", "a late refresh still supplies the next track");
    }
  }

  for (const delay of [13_000, 17_000, 24_000]) {
    now = 300_000;
    const played: string[] = [];
    let seek = 0;
    respond = async () => sample("a", "b");
    const buffered = createRadioController(
      () => respond(),
      (head) => {
        played.push(head.track.trackId);
        seek = now - head.segmentStartServerMs;
      },
      () => errors++,
    );
    await buffered.tune();
    now += 1000;
    const delayed = sample("b", "c");
    delayed.slot.offsetMs = 400;
    respond = async () => {
      now += delay;
      return { ...delayed, receivedAt: now };
    };
    await buffered.tick();
    assertEqual(played.join(), "a,b", "refresh completion leaves handoff to the clock");
    respond = async () => sample("d");
    if (delay === 24_000) {
      await buffered.tick();
      assertEqual(played.join(), "a,b,d", "a fully elapsed next slot requires a live read");
    } else {
      respond = async () => {
        throw new Error("unavailable");
      };
      await buffered.tick();
      assertEqual(played.join(), "a,b,c", "a newly buffered live track needs no blocking read");
      assertEqual(seek, 0, "late delivery must not shorten the remaining audio again");
      now = 325_000;
      respond = async () => sample("d");
      await buffered.tick();
      assertEqual(played.join(), "a,b,c,d", "the following boundary stays on station time");
    }
  }

  const stuck = Promise.withResolvers<RadioSlotFetch>();
  let aborted = false;
  const retryRadio = createRadioController(
    (signal) => {
      if (aborted) {
        return Promise.resolve(sample("reconnected"));
      }
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return stuck.promise;
    },
    (head) => plays.push(head.track.trackId),
    () => errors++,
  );
  const first = retryRadio.tune();
  await retryRadio.retry();
  assertEqual(aborted, true, "a listener can replace a hung request");
  stuck.resolve(sample("old"));
  await first;
  assertEqual(plays.at(-1), "reconnected", "a late reply cannot reverse a retry");
} finally {
  Date.now = wallClock;
  Object.defineProperty(performance, "now", monotonicClock);
}
