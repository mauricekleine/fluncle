import { describe, expect, it, vi } from "vitest";
import llmsTxt from "../../../public/llms.txt?raw";

vi.mock("./tracks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tracks")>()),
  listTracks: vi.fn(async () => ({ tracks: [] })),
}));
vi.mock("./galaxies-map", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./galaxies-map")>()),
  isGalaxyMapFullyNamed: vi.fn(async () => false),
}));

const { handleAgentDiscovery } = await import("./agent-discovery");

function listenPages(): string[] {
  const listen = llmsTxt.split("## Listen")[1]?.split("\n## ")[0] ?? "";

  return [...listen.matchAll(/\]\((https:\/\/www\.fluncle\.com\/[^)]*)\)/g)].flatMap((match) =>
    match[1] ? [match[1]] : [],
  );
}

describe("the markdown home — Accept: text/markdown on /", () => {
  it("names every web page llms.txt lists under Listen", async () => {
    const res = await handleAgentDiscovery(
      new Request("https://www.fluncle.com/", { headers: { accept: "text/markdown" } }),
    );
    const body = (await res?.text()) ?? "";
    const pages = listenPages();

    expect(pages.length).toBeGreaterThan(5);
    for (const page of pages) {
      expect(body, `markdown home is missing ${page}`).toContain(`(${page})`);
    }
  });

  it("names the track-by-id API that llms.txt lists under Data", async () => {
    const res = await handleAgentDiscovery(
      new Request("https://www.fluncle.com/", { headers: { accept: "text/markdown" } }),
    );
    const body = (await res?.text()) ?? "";
    const trackById = "(https://www.fluncle.com/api/v1/tracks/{idOrLogId})";

    expect(llmsTxt).toContain(trackById);
    expect(body).toContain(`[Track by id]${trackById}`);
  });

  it("names every key the identity lookup accepts, in both discovery maps", async () => {
    const res = await handleAgentDiscovery(
      new Request("https://www.fluncle.com/", { headers: { accept: "text/markdown" } }),
    );
    const body = (await res?.text()) ?? "";

    for (const key of ["isrc", "mbid", "spotify", "deezer"]) {
      expect(llmsTxt, `llms.txt is missing ?${key}=`).toContain(`?${key}={`);
      expect(body, `markdown home is missing ?${key}=`).toContain(`?${key}={`);
    }
  });
});
