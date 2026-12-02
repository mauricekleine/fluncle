import { afterEach, describe, expect, mock, test } from "bun:test";

import { buildScene } from "../../../video/src/pipeline/scene.ts";
import { GLSL } from "../../../video/src/remotion/journey/glsl.ts";
import {
  buildAllFindingsPlan,
  buildPlan,
  classifyPlanRef,
  isAllPlan,
  isLogId,
  isMixtapeCoordinate,
  matchPlanByHandle,
  parseDotenv,
} from "./plan.ts";

describe("isLogId", () => {
  test("real Fluncle coordinates match (findings + a mixtape)", () => {
    expect(isLogId("011.9.8I")).toBe(true);
    expect(isLogId("019.F.1A")).toBe(true);
    expect(isLogId("007.8.1B")).toBe(true);
    expect(isLogId("032.0.4L")).toBe(true);
  });

  test("a galaxy-slug plan handle never matches", () => {
    expect(isLogId("dark-aurora-roller")).toBe(false);
    expect(isLogId("rolling-deep")).toBe(false);
  });

  test("near-misses and junk are not coordinates", () => {
    expect(isLogId("12.3.45")).toBe(false);
    expect(isLogId("011.9.8")).toBe(false);
    expect(isLogId("")).toBe(false);
    expect(isLogId("abc")).toBe(false);
  });

  test("surrounding whitespace is tolerated", () => {
    expect(isLogId("  019.F.1A  ")).toBe(true);
  });
});

describe("classifyPlanRef", () => {
  test("a coordinate routes to the mixtape-logId resolver", () => {
    expect(classifyPlanRef("019.F.1A")).toEqual({ kind: "logId", value: "019.F.1A" });
  });

  test("anything else routes to the plan-handle resolver (the live flow)", () => {
    expect(classifyPlanRef("dark-aurora-roller")).toEqual({
      kind: "handle",
      value: "dark-aurora-roller",
    });
  });

  test("the value is trimmed before it is routed", () => {
    expect(classifyPlanRef("  019.F.1A ")).toEqual({ kind: "logId", value: "019.F.1A" });
    expect(classifyPlanRef(" dark-aurora-roller ")).toEqual({
      kind: "handle",
      value: "dark-aurora-roller",
    });
  });
});

describe("matchPlanByHandle", () => {
  const plans = [
    { hasVideo: false, id: "p1", title: "dark-aurora-roller" },
    { hasVideo: false, id: "p2", title: "rolling-deep" },
  ];

  test("finds the plan whose galaxy-slug handle matches", () => {
    expect(matchPlanByHandle(plans, "dark-aurora-roller")?.id).toBe("p1");
  });

  test("comparison is case / space / underscore-insensitive", () => {
    expect(matchPlanByHandle(plans, "Dark Aurora Roller")?.id).toBe("p1");
    expect(matchPlanByHandle(plans, "dark_aurora_roller")?.id).toBe("p1");
  });

  test("no matching handle → null (buildPlan then holds + falls to the fixture)", () => {
    expect(matchPlanByHandle(plans, "no-such-plan")).toBeNull();
  });

  test("a TAKE (hasVideo) is never a plan, even on a title collision", () => {
    const withTake = [{ hasVideo: true, id: "t1", title: "dark-aurora-roller" }, ...plans];
    expect(matchPlanByHandle(withTake, "dark-aurora-roller")?.id).toBe("p1");
  });
});

describe("parseDotenv", () => {
  test("reads KEY=VALUE, strips quotes, skips comments + blanks", () => {
    const env = parseDotenv(
      ["# a comment", "", 'FLUNCLE_API_TOKEN="tok-123"', "FLUNCLE_API_BASE_URL=https://x.dev"].join(
        "\n",
      ),
    );
    expect(env.FLUNCLE_API_TOKEN).toBe("tok-123");
    expect(env.FLUNCLE_API_BASE_URL).toBe("https://x.dev");
  });

  test("a value containing '=' keeps everything after the first '='", () => {
    expect(parseDotenv("K=a=b=c").K).toBe("a=b=c");
  });
});

describe("isAllPlan", () => {
  test("the RANDOM-VJ sentinel matches, case- and whitespace-insensitively", () => {
    expect(isAllPlan("all")).toBe(true);
    expect(isAllPlan("ALL")).toBe(true);
    expect(isAllPlan("  All  ")).toBe(true);
  });

  test("everything else (a coordinate, a handle, nothing) is not VJ mode", () => {
    expect(isAllPlan("019.F.1A")).toBe(false);
    expect(isAllPlan("dark-aurora-roller")).toBe(false);
    expect(isAllPlan("allnighter")).toBe(false);
    expect(isAllPlan(undefined)).toBe(false);
  });
});

describe("isMixtapeCoordinate", () => {
  test("the `F`-galaxy coordinate is a mixtape; a numeric galaxy is a finding", () => {
    expect(isMixtapeCoordinate("019.F.1A")).toBe(true);
    expect(isMixtapeCoordinate("019.1.7X")).toBe(false);
    expect(isMixtapeCoordinate("011.9.8I")).toBe(false);
  });

  test("is case- and whitespace-tolerant, and rejects non-coordinates", () => {
    expect(isMixtapeCoordinate("  019.f.1a ")).toBe(true);
    expect(isMixtapeCoordinate("dark-aurora-roller")).toBe(false);
    expect(isMixtapeCoordinate("")).toBe(false);
  });
});

describe("buildAllFindingsPlan", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const notFound = (): Response => new Response("no", { status: 404 });

  const capture = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      await run();
      return null;
    } catch (error) {
      return error;
    }
  };

  type TrackFeedRowBody = { logId: string; title: string; artists: string[]; durationMs: number };
  type TrackFeedPageBody = { tracks: TrackFeedRowBody[]; nextCursor?: string };

  const feedMock = (
    pages: Record<string, TrackFeedPageBody>,
  ): ((url: string) => Promise<Response>) => {
    return async (url: string): Promise<Response> => {
      const u = new URL(url);
      if (u.pathname === "/api/v1/findings") {
        const cursor = u.searchParams.get("cursor") ?? "";
        const page = pages[cursor];
        return page ? json(page) : notFound();
      }
      if (u.pathname.endsWith("/props.json")) {
        return json({ palette: { accent: "#abcdef" }, seed: 7, track: {} });
      }

      return notFound();
    };
  };

  test("drains the feed across pages, excludes the mixtape, and enriches each finding", async () => {
    globalThis.fetch = mock(
      feedMock({
        "": {
          nextCursor: "cursor==2",
          tracks: [
            { artists: ["Fluncle"], durationMs: 500, logId: "019.F.1A", title: "Mixtape" },
            { artists: ["A1"], durationMs: 1000, logId: "039.2.2E", title: "T1" },
          ],
        },
        "cursor==2": {
          tracks: [{ artists: ["A2"], durationMs: 2000, logId: "011.9.8I", title: "T2" }],
        },
      }),
    ) as unknown as typeof fetch;

    const plan = await buildAllFindingsPlan();

    expect(plan.map((p) => p.logId).sort()).toEqual(["011.9.8I", "039.2.2E"]);
    const first = plan.find((p) => p.logId === "039.2.2E");
    expect(first?.title).toBe("T1");
    expect(first?.artists).toEqual(["A1"]);
    expect(first?.palette?.accent).toBe("#abcdef");
    expect(first?.seed).toBe(7);
    expect(first?.replay?.replayable).toBe(false);
  });

  test("a repeating cursor bails instead of paging forever", async () => {
    globalThis.fetch = mock(
      feedMock({
        "": {
          nextCursor: "loop",
          tracks: [{ artists: [], durationMs: 1, logId: "039.2.2E", title: "T" }],
        },
        loop: {
          nextCursor: "loop",
          tracks: [{ artists: [], durationMs: 1, logId: "007.8.1B", title: "T" }],
        },
      }),
    ) as unknown as typeof fetch;
    const error = await capture(() => buildAllFindingsPlan());
    expect((error as Error).message).toMatch(/repeating cursor/);
  });

  test("a non-OK page THROWS — fail fast + loud, never a silent dead show", async () => {
    globalThis.fetch = mock(async (): Promise<Response> => notFound()) as unknown as typeof fetch;
    const error = await capture(() => buildAllFindingsPlan());
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/\/api\/v1\/findings returned 404/);
  });

  test("a thrown fetch (network fault / 403) THROWS, naming the cause", async () => {
    globalThis.fetch = mock(async (): Promise<Response> => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const error = await capture(() => buildAllFindingsPlan());
    expect((error as Error).message).toMatch(/\/api\/v1\/findings fetch failed/);
  });

  test("a feed of only the mixtape THROWS (empty pool after exclusion, no dead show)", async () => {
    globalThis.fetch = mock(
      feedMock({
        "": {
          tracks: [{ artists: ["Fluncle"], durationMs: 1, logId: "019.F.1A", title: "Mixtape" }],
        },
      }),
    ) as unknown as typeof fetch;
    const error = await capture(() => buildAllFindingsPlan());
    expect((error as Error).message).toMatch(/pool is empty/);
  });

  test("preserves multilayer composition.tsx replay and usesDrop even when a single-layer liveReady scene.json artifact exists", async () => {
    const twoLayerSource = `
const BASE = /* glsl */ \`
void main() {
  gl_FragColor = vec4(vec3(0.05), 1.0);
}\`;
const OVERLAY = /* glsl */ \`
void main() {
  gl_FragColor = vec4(vec3(u_audioDrop), 0.7);
}\`;
export const Composition = () => (
  <AbsoluteFill>
    <ShaderLayer fragmentShader={BASE} />
    <ShaderLayer fragmentShader={OVERLAY} />
  </AbsoluteFill>
);
`;
    const built = buildScene({
      at: "2026-01-01T00:00:00Z",
      glsl: GLSL,
      grainFamily: "film",
      id: "011.9.8I",
      kind: "finding",
      metricsReport: {},
      palette: ["#090a0b", "#ff6b57", "#f5b800", "#f4ead7"],
      source: twoLayerSource,
    });
    expect(built.scene).not.toBeNull();
    expect(built.scene?.liveReady).toBe(true);

    const mockWithArtifact = (includeSceneJson: boolean): typeof fetch =>
      mock(async (url: string): Promise<Response> => {
        const u = new URL(url);
        if (u.pathname === "/api/v1/tracks/019.F.1A") {
          return json({
            mixtape: {
              members: [
                { artists: ["Artist"], durationMs: 180000, logId: "011.9.8I", title: "Two Layer" },
              ],
            },
          });
        }
        if (u.pathname === "/011.9.8I/props.json") {
          return json({ palette: { accent: "#ff6b57" }, seed: 42, track: {} });
        }
        if (u.pathname === "/011.9.8I/scene.json") {
          return includeSceneJson ? json(built.scene) : notFound();
        }
        if (u.pathname === "/011.9.8I/composition.tsx") {
          return new Response(twoLayerSource, { headers: { "content-type": "text/plain" } });
        }
        return notFound();
      }) as unknown as typeof fetch;

    globalThis.fetch = mockWithArtifact(false);
    const withoutArtifact = await buildPlan("019.F.1A");
    expect(withoutArtifact[0]?.replay?.layers).toHaveLength(2);
    expect(withoutArtifact[0]?.replay?.usesDrop).toBe(true);

    globalThis.fetch = mockWithArtifact(true);
    const withArtifact = await buildPlan("019.F.1A");
    expect(withArtifact[0]?.replay?.layers).toHaveLength(2);
    expect(withArtifact[0]?.replay?.usesDrop).toBe(true);
    expect(withArtifact[0]?.replay?.layers?.[1]?.blend).toBe("over");
    expect(withArtifact[0]?.scenePalette).toEqual(["#090a0b", "#ff6b57", "#f5b800", "#f4ead7"]);
  });
});
