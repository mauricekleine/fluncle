import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { buildCaption, type CaptionTrack } from "./caption";
import {
  buildNoteText,
  buildRenderJson,
  EXTRA_VARIANT_SOURCES,
  missingContractFiles,
  parseShipArgs,
  resolveBundlePaths,
  shouldReuseSquare,
  squareInputsHash,
} from "./ship";

describe("parseShipArgs", () => {
  test("parses a bare positional with no flags", () => {
    const flags = parseShipArgs(["spotify:track:abc123"]);

    expect(flags.trackInput).toBe("spotify:track:abc123");
    expect(flags.vehicle).toBeUndefined();
    expect(flags.grain).toBeUndefined();
    expect(flags.model).toBeUndefined();
    expect(flags.reasoning).toBeUndefined();
    expect(flags.register).toBeUndefined();
    expect(flags.plateSubject).toBeUndefined();

    expect(flags.pruneAudio).toBe(false);
  });

  test("--prune-audio opts into deleting the shipped preview audio", () => {
    expect(parseShipArgs(["id", "--prune-audio"]).pruneAudio).toBe(true);
  });

  test("parses every flag, trimming string values", () => {
    const flags = parseShipArgs([
      "004.6.0K",
      "--vehicle",
      " voronoi cellular ",
      "--grain",
      "grainCoarseSilver",
      "--model",
      "anthropic/claude-opus-5",
      "--reasoning",
      "high",
      "--register",
      "abstract",
    ]);

    expect(flags.vehicle).toBe("voronoi cellular");
    expect(flags.grain).toBe("grainCoarseSilver");
    expect(flags.model).toBe("anthropic/claude-opus-5");
    expect(flags.reasoning).toBe("high");
    expect(flags.register).toBe("abstract");
  });

  test("--plate-subject is trimmed + lowercased (the subject-kind ledger entry)", () => {
    expect(parseShipArgs(["id", "--plate-subject", " Hull "]).plateSubject).toBe("hull");
    expect(parseShipArgs(["id"]).plateSubject).toBeUndefined();
  });

  test("accepts all three register values", () => {
    for (const register of ["abstract", "representational", "framed"] as const) {
      expect(parseShipArgs(["id", "--register", register]).register).toBe(register);
    }
  });

  test("rejects an invalid register value", () => {
    expect(() => parseShipArgs(["id", "--register", "surreal"])).toThrow(
      /--register must be one of/,
    );
  });

  test("throws (with usage) when the positional track id is missing", () => {
    expect(() => parseShipArgs(["--vehicle", "tag"])).toThrow(/usage: bun src\/pipeline\/ship\.ts/);
  });

  test("throws on an unknown flag", () => {
    expect(() => parseShipArgs(["id", "--bogus"])).toThrow();
  });
});

describe("resolveBundlePaths", () => {
  test("joins every bundle file under outDir/logId", () => {
    const paths = resolveBundlePaths("/out", "004.6.0K");

    expect(paths.bundle).toBe(path.join("/out", "004.6.0K"));
    expect(paths.footage).toBe(path.join("/out", "004.6.0K", "footage.mp4"));
    expect(paths.footageSocial).toBe(path.join("/out", "004.6.0K", "footage.social.mp4"));
    expect(paths.footageLandscape).toBe(path.join("/out", "004.6.0K", "footage.landscape.mp4"));
    expect(paths.footageLandscapeSocial).toBe(
      path.join("/out", "004.6.0K", "footage.landscape.social.mp4"),
    );
    expect(paths.footageNotext).toBe(path.join("/out", "004.6.0K", "footage.notext.mp4"));
    expect(paths.poster).toBe(path.join("/out", "004.6.0K", "poster.jpg"));
    expect(paths.notePath).toBe(path.join("/out", "004.6.0K", "note.txt"));
    expect(paths.compositionPath).toBe(path.join("/out", "004.6.0K", "composition.tsx"));
    expect(paths.propsOutPath).toBe(path.join("/out", "004.6.0K", "props.json"));
    expect(paths.intentOutPath).toBe(path.join("/out", "004.6.0K", "intent.json"));
    expect(paths.renderOutPath).toBe(path.join("/out", "004.6.0K", "render.json"));
    expect(paths.sceneOutPath).toBe(path.join("/out", "004.6.0K", "scene.json"));
  });
});

describe("EXTRA_VARIANT_SOURCES", () => {
  test("maps the three documented extra-variant suffixes to distinct filenames", () => {
    const suffixes = EXTRA_VARIANT_SOURCES.map((s) => s.suffix).sort();
    expect(suffixes).toEqual([".landscape", ".notext", ".notext.landscape"]);

    const pathKeys = new Set(EXTRA_VARIANT_SOURCES.map((s) => s.pathKey));
    expect(pathKeys.size).toBe(EXTRA_VARIANT_SOURCES.length);
  });

  test("the clean-landscape escape hatch maps .notext.landscape -> footageLandscape", () => {
    const source = EXTRA_VARIANT_SOURCES.find((s) => s.suffix === ".notext.landscape");
    expect(source?.masterFlag).toBe("footageLandscape");
    expect(source?.pathKey).toBe("footageLandscape");
  });
});

describe("buildRenderJson", () => {
  const base = {
    compositionId: "MyComp",
    grain: "grainCoarseSilver",
    hasCompositionFile: true,
    hasIntentFile: true,
    hasPropsFile: true,
    model: "anthropic/claude-opus-5",
    palette: "amber-warm",
    paletteSwatches: ["#e8a94b", "#f2c976", "#171208"],
    plateSubject: null,
    reasoning: "high",
    register: "abstract",
    structure: { confidence: 0.9, dominant: "cellular" as const },
    trackId: "abc123",
    variants: { "footage.mp4": { aspect: "square" as const, hideOverlay: true } },
    vehicle: "voronoi cellular",
  };

  test("carries every field through, including the register + structure axes", () => {
    const json = buildRenderJson(base);

    expect(json).toMatchObject({
      compositionId: "MyComp",
      compositionSource: "composition.tsx",
      grain: "grainCoarseSilver",
      intent: "intent.json",
      model: "anthropic/claude-opus-5",
      props: "props.json",
      reasoning: "high",
      register: "abstract",
      structure: { confidence: 0.9, dominant: "cellular" },
      trackId: "abc123",
      vehicle: "voronoi cellular",
    });

    expect(json.plateSubject).toBeNull();

    expect(json.palette).toBe("amber-warm");
    expect(json.paletteSwatches).toEqual(["#e8a94b", "#f2c976", "#171208"]);
  });

  test("a plate render carries its subject kind through to the ledger", () => {
    const json = buildRenderJson({ ...base, plateSubject: "hull" });

    expect(json.plateSubject).toBe("hull");
  });

  test("a null structure is preserved as null (warn-not-fail contract)", () => {
    const json = buildRenderJson({ ...base, structure: null });

    expect(json.structure).toBeNull();
  });

  test("missing composition/intent/props files null out their pointers", () => {
    const json = buildRenderJson({
      ...base,
      hasCompositionFile: false,
      hasIntentFile: false,
      hasPropsFile: false,
    });

    expect(json.compositionSource).toBeNull();
    expect(json.intent).toBeNull();
    expect(json.props).toBeNull();
  });

  test("a null register is preserved as null (warn-not-fail contract)", () => {
    const json = buildRenderJson({ ...base, register: null });

    expect(json.register).toBeNull();
  });
});

describe("missingContractFiles", () => {
  const paths = resolveBundlePaths("/out", "032.0.4L");

  test("the contract is composition.tsx + props.json + render.json", () => {
    expect(missingContractFiles(paths, () => false)).toEqual([
      "composition.tsx",
      "props.json",
      "render.json",
    ]);
  });

  test("a complete bundle reports nothing missing", () => {
    expect(missingContractFiles(paths, () => true)).toEqual([]);
  });

  test("a bundle missing props + composition names both by basename (the ship regression)", () => {
    const present = new Set([paths.renderOutPath, paths.footage, paths.footageSocial]);
    expect(missingContractFiles(paths, (p) => present.has(p))).toEqual([
      "composition.tsx",
      "props.json",
    ]);
  });

  test("a bundle with only render.json missing names it alone", () => {
    const present = new Set([paths.compositionPath, paths.propsOutPath]);
    expect(missingContractFiles(paths, (p) => present.has(p))).toEqual(["render.json"]);
  });
});

describe("squareInputsHash — the square crop source cache key", () => {
  const base = {
    bundleHash: "b".repeat(16),
    compositionId: "MyComp",
    propsSource: '{"aspect":"portrait","bpm":174}',
  };

  test("is stable for identical inputs (a fresh square is reused)", () => {
    expect(squareInputsHash(base)).toBe(squareInputsHash({ ...base }));
  });

  test("a changed bundle hash (a portrait re-render off a new composition) invalidates it", () => {
    expect(squareInputsHash({ ...base, bundleHash: "c".repeat(16) })).not.toBe(
      squareInputsHash(base),
    );
  });

  test("a changed composition id invalidates it", () => {
    expect(squareInputsHash({ ...base, compositionId: "OtherComp" })).not.toBe(
      squareInputsHash(base),
    );
  });

  test("changed props (re-analyzed audio) invalidate it", () => {
    expect(squareInputsHash({ ...base, propsSource: '{"aspect":"portrait","bpm":140}' })).not.toBe(
      squareInputsHash(base),
    );
  });

  test("the NUL separators stop the three inputs bleeding across their boundary", () => {
    const a = squareInputsHash({
      bundleHash: base.bundleHash,
      compositionId: "MyComp",
      propsSource: "X",
    });
    const b = squareInputsHash({
      bundleHash: base.bundleHash,
      compositionId: "MyCom",
      propsSource: "pX",
    });
    expect(a).not.toBe(b);
  });
});

describe("shouldReuseSquare — the cached-square reuse gate", () => {
  test("reuses when the sidecar fingerprint matches (fresh square, inputs unchanged)", () => {
    expect(shouldReuseSquare("abc1230000000000", "abc1230000000000")).toBe(true);
  });

  test("re-renders when the fingerprint differs (stale square after a portrait re-render)", () => {
    expect(shouldReuseSquare("abc1230000000000", "def4560000000000")).toBe(false);
  });

  test("reuses a square with NO sidecar (a direct social-preview square / pre-fix artifact)", () => {
    expect(shouldReuseSquare("abc1230000000000", null)).toBe(true);
  });
});

describe("buildNoteText", () => {
  test("delegates to buildCaption", () => {
    const track: CaptionTrack = {
      addedAt: "2026-06-08T12:00:00Z",
      artists: ["Artist One"],
      logId: "001.1.1A",
      title: "The Title",
    };

    expect(buildNoteText(track, 2020)).toBe(buildCaption(track, 2020));
  });
});

test("admin tracks video discovers a ship bundle and requests its uploads in order", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fluncle-ship-bundle-"));
  const logId = "004.7.2I";
  const { bundle, ...paths } = resolveBundlePaths(dir, logId);
  const requests: unknown[] = [];
  const server = Bun.serve({
    async fetch(request) {
      requests.push(await request.json());
      return Response.json({ logId, trackId: "track-1", uploads: [] });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  try {
    mkdirSync(bundle);
    for (const file of Object.values(paths)) {
      writeFileSync(file, "");
    }
    const cli = path.resolve(import.meta.dirname, "../../../../apps/cli/src/cli.ts");
    const upload = async () => {
      const proc = Bun.spawn(
        [process.execPath, cli, "admin", "tracks", "video", logId, "--dir", bundle, "--json"],
        {
          env: {
            ...process.env,
            FLUNCLE_API_BASE_URL: `http://127.0.0.1:${server.port}`,
            FLUNCLE_API_TOKEN: "test-token",
            NODE_ENV: "test",
          },
          stdout: "pipe",
          timeout: 5000,
        },
      );
      const [exitCode, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).json()]);
      expect(exitCode).toBe(1);
      return stdout;
    };

    expect(await upload()).toMatchObject({ code: "presign_missing" });
    expect(requests).toEqual([
      {
        fields: [
          "footage",
          "footage-social",
          "footage-notext",
          "footage-landscape",
          "footage-landscape-social",
          "poster",
          "note",
          "composition",
          "props",
          "render",
          "intent",
          "metrics",
          "scene",
        ],
      },
    ]);

    rmSync(paths.propsOutPath);
    expect(await upload()).toMatchObject({
      code: "bundle_incomplete",
      message: expect.stringContaining("missing props.json"),
    });
    expect(requests).toHaveLength(1);
  } finally {
    await server.stop(true);
    rmSync(dir, { force: true, recursive: true });
  }
}, 12_000);
