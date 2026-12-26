import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEvent, installFakeDom } from "@/test/fake-dom";
import { type RadioNowPlaying } from "@/lib/tracks";

const fetchRadioNowPlaying = vi.fn<() => Promise<RadioNowPlaying>>();

vi.mock("@/lib/tracks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tracks")>();
  return {
    ...actual,
    fetchRadioNowPlaying: () => fetchRadioNowPlaying(),
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

describe("RadioPage persistent audio element", () => {
  let dom: ReturnType<typeof installFakeDom>;

  beforeEach(() => {
    fetchRadioNowPlaying.mockReset();
    dom = installFakeDom();
  });

  afterEach(() => {
    dom.restore();
  });

  it("keeps the exact same audio DOM node from the Begin gesture through first slot arrival", async () => {
    const slotDeferred = deferred<RadioNowPlaying>();
    fetchRadioNowPlaying.mockReturnValueOnce(slotDeferred.promise);

    const { RadioPage } = await import("./radio");
    const container = dom.doc.createElement("div");
    dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    await act(async () => {
      root.render(<RadioPage />);
    });

    const initialAudios = container.queryAllByTag("audio");
    expect(initialAudios).toHaveLength(1);
    const unlockedAudio = initialAudios[0];
    expect(unlockedAudio).toBeDefined();

    const beginButton = container
      .queryAllByTag("button")
      .find((button) => button.textContent.trim() === "Begin");
    expect(beginButton).toBeDefined();

    await act(async () => {
      beginButton?.dispatchEvent(new FakeEvent("click", { bubbles: true, cancelable: true }));
    });

    expect(unlockedAudio?.play).toHaveBeenCalledTimes(1);
    expect(container.queryAllByTag("audio")).toHaveLength(1);
    expect(container.queryAllByTag("audio")[0]).toBe(unlockedAudio);

    const observationUrl = "https://found.fluncle.com/001.1.1A/observation.mp3?v=1";
    await act(async () => {
      slotDeferred.resolve({
        currentTrack: {
          addedAt: "2026-06-10T00:00:00.000Z",
          addedToSpotify: true,
          artists: ["Calibre"],
          durationMs: 240_000,
          enrichmentStatus: "done",
          logId: "001.1.1A",
          observationAudioUrl: observationUrl,
          observationDurationMs: 20_000,
          postedToTelegram: true,
          spotifyUrl: "https://open.spotify.com/track/track-a",
          title: "Signal",
          trackId: "track-a",
          videoSquaredAt: "2026-06-10T00:00:00.000Z",
        },
        offsetMs: 4_000,
        scheduleVersion: "1:2026-06-10T00:00:00.000Z",
        serverEpochMs: Date.now(),
        totalLoopDurationMs: 20_000,
        trackCount: 1,
      });
      await slotDeferred.promise;
    });

    const stageMain = container
      .queryAllByTag("main")
      .find((el) => el.className.includes("radio-stage"));
    expect(stageMain).toBeDefined();

    const postSlotAudios = container.queryAllByTag("audio");
    expect(postSlotAudios).toHaveLength(1);
    expect(postSlotAudios[0]).toBe(unlockedAudio);
    expect(postSlotAudios[0]?.src).toBe(observationUrl);

    await act(async () => {
      root.unmount();
    });
  });
});
