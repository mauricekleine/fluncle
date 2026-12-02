import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildPlan as buildBridgePlan } from "./bridge/plan.ts";
import { buildPlan as buildGlassPlan } from "./glass/plan.ts";

test("both live plans preserve their JSON contract for archived scenes and unavailable artifacts", async () => {
  const members = [
    {
      artists: ["Tracklist artist"],
      durationMs: 1000,
      logId: "011.9.8I",
      title: "Tracklist title",
    },
    { artists: [], logId: "007.8.1B", title: "Missing" },
    { artists: [], logId: "039.2.2E", title: "Failed" },
  ];
  const palette = { accent: "#abcdef" };
  const scenePalette = ["#101011", "#202022", "#303033", "#404044"];
  const artworkUrl = "https://example.test/cover.jpg";
  const body =
    "uniform sampler2D u_art;\nuniform sampler2D u_plate;\nvoid main() { gl_FragColor = texture2D(u_art, vec2(0.0)) + texture2D(u_plate, vec2(0.0)); }";
  const composition = `const F = \`${body}\`;
export const C = () => <ShaderLayer fragmentShader={F} textures={{u_art: art, u_plate: plate}} />;`;
  const glassBase = "https://found.fluncle.com";
  const bridgeBase = process.env.FLUNCLE_FOUND_BASE ?? glassBase;
  const webBase = process.env.FLUNCLE_WEB_BASE ?? "https://www.fluncle.com";
  const dir = await mkdtemp(join(tmpdir(), "live-plan-"));
  const oldTracklist = process.env.FLUNCLE_SHOW_PLAN;
  const realFetch = globalThis.fetch;

  try {
    const tracklist = join(dir, "tracklist.json");
    await Bun.write(tracklist, JSON.stringify(members));
    process.env.FLUNCLE_SHOW_PLAN = tracklist;
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url === "https://www.fluncle.com/api/v1/findings?limit=500") {
          return Response.json({ tracks: [{ logId: "011.9.8I", videoVehicle: "plate" }] });
        }
        if (url === `${webBase}/api/v1/tracks/019.F.1A`) {
          return Response.json({ mixtape: { members } });
        }
        if ([glassBase, bridgeBase].some((base) => url === `${base}/039.2.2E/composition.tsx`)) {
          throw new Error("offline");
        }
        const base = [glassBase, bridgeBase].find((origin) =>
          url.startsWith(`${origin}/011.9.8I/`),
        );
        switch (base && url.slice(`${base}/011.9.8I/`.length)) {
          case "props.json":
            return Response.json({
              palette,
              seed: 7,
              track: {
                artists: ["Archived artist"],
                artworkUrl,
                discoveredAt: "2026-01-02",
                durationMs: 2000,
                title: "Archived title",
              },
            });
          case "scene.json":
            return Response.json({ palette: scenePalette });
          case "composition.tsx":
            return new Response(composition);
          default:
            return new Response(null, { status: 404 });
        }
      },
      { preconnect: realFetch.preconnect },
    );

    const replay = (base: string) => {
      const textures = [
        { name: "u_art", source: "artwork", url: artworkUrl },
        { name: "u_plate", source: "plate", url: `${base.replace(/\/+$/, "")}/011.9.8I/plate.png` },
      ];
      return {
        body,
        customUniforms: [],
        layers: [{ blend: "opaque", body, customUniforms: [], textures }],
        replayable: true,
        textures,
        usesDrop: false,
      };
    };
    const unavailable = {
      customUniforms: [],
      layers: [],
      reason: "composition.tsx unavailable",
      replayable: false,
    };

    expect(JSON.stringify(await buildGlassPlan())).toBe(
      JSON.stringify([
        {
          artists: ["Archived artist"],
          durationMs: 2000,
          foundAt: "2026-01-02",
          logId: "011.9.8I",
          palette,
          replay: replay(glassBase),
          scenePalette,
          seed: 7,
          title: "Archived title",
          videoVehicle: "plate",
        },
        ...members.slice(1).map(({ artists, logId, title }) => ({
          artists,
          durationMs: null,
          foundAt: null,
          logId,
          palette: null,
          replay: { ...unavailable, textures: [], usesDrop: false },
          seed: null,
          title,
          videoVehicle: null,
        })),
      ]),
    );

    expect(JSON.stringify(await buildBridgePlan("019.F.1A"))).toBe(
      JSON.stringify([
        Object.assign(
          {
            artists: ["Archived artist"],
            durationMs: 2000,
            logId: "011.9.8I",
            title: "Archived title",
          },
          { palette, seed: 7 },
          { foundAt: "2026-01-02", scenePalette },
          { replay: replay(bridgeBase) },
        ),
        Object.assign(members[1], { replay: unavailable }),
        Object.assign(members[2], {
          replay: { ...unavailable, reason: "composition.tsx fetch failed" },
        }),
      ]),
    );
  } finally {
    globalThis.fetch = realFetch;
    if (oldTracklist === undefined) {
      delete process.env.FLUNCLE_SHOW_PLAN;
    } else {
      process.env.FLUNCLE_SHOW_PLAN = oldTracklist;
    }
    await rm(dir, { force: true, recursive: true });
  }
});
