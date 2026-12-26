import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RecordingCueRail } from "@/components/admin/recording-cue-rail";
import { StudioEnergyLane } from "@/components/admin/studio-energy-lane";
import { FakeEvent, installFakeDom } from "@/test/fake-dom";
import { Route } from "./admin/studio.$recordingId";

vi.mock("@/components/admin/admin-shell", () => ({
  AdminShell: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/components/admin/recording-cue-rail", { spy: true });
vi.mock("@/components/admin/studio-energy-lane", { spy: true });

it("keeps the playhead live without redrawing cues and marks the exact time between ticks", async () => {
  const Page = Route.options.component;
  if (!Page) {
    throw new Error("Missing Studio page");
  }

  const dom = installFakeDom();
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  const container = dom.doc.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(Route, "useLoaderData").mockReturnValue({
    createdAt: "",
    hasVideo: true,
    id: "take",
    r2Key: "take.mp4",
    title: "Test",
    tracklist: [{ artists: ["Artist"], id: "one", startMs: 2000, title: "First" }],
    updatedAt: "",
    version: 1,
  });

  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Page />
        </QueryClientProvider>,
      );
    });
    const video = container.queryAllByTag("video")[0];
    if (!video) {
      throw new Error("Missing Studio player");
    }
    expect(RecordingCueRail).toHaveBeenCalled();
    expect(StudioEnergyLane).toHaveBeenCalled();
    vi.mocked(RecordingCueRail).mockClear();
    vi.mocked(StudioEnergyLane).mockClear();

    for (const seconds of [5, 10, 15]) {
      await act(async () => {
        video.currentTime = seconds;
        video.dispatchEvent(new FakeEvent("timeupdate"));
      });
      const playhead = container
        .queryAllByTag("span")
        .find((el) => el.className === "studio-playhead");
      expect(playhead?.style.left).toBe(`${(seconds / video.duration) * 100}%`);
    }
    expect(RecordingCueRail).not.toHaveBeenCalled();
    expect(StudioEnergyLane).not.toHaveBeenCalled();

    await act(async () => {
      video.duration = 40;
      video.dispatchEvent(new FakeEvent("durationchange"));
    });
    const tick = container.queryAllByTag("span").find((el) => el.className === "studio-cue-tick");
    expect(tick?.style.left).toBe("5%");

    await act(async () => {
      container
        .queryAllByTag("button")
        .find((el) => el.getAttribute("aria-label")?.startsWith("Seek to this cue"))
        ?.dispatchEvent(new FakeEvent("click", { bubbles: true }));
    });
    expect(video.currentTime).toBe(2);

    await act(async () => {
      video.currentTime = 15.456;
      container
        .queryAllByTag("button")
        .find((el) => el.textContent.includes("Re-mark"))
        ?.dispatchEvent(new FakeEvent("click", { bubbles: true }));
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = fetch.mock.calls[0]?.[1].body;
    if (typeof body !== "string") {
      throw new Error("Missing cue request body");
    }
    expect(JSON.parse(body)).toMatchObject({
      cues: [{ startMs: 15456 }],
    });
  } finally {
    await act(async () => root.unmount());
    client.clear();
    dom.restore();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
