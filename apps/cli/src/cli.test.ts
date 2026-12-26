import { describe, expect, test as bunTest } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fluncleAsciiLogo, fluncleTagline } from "./brand";
import { unmatchedRowLine } from "./commands/admin-catalogue-command";
import {
  ARTIST_RULE_BOUNDARY,
  artistRuleLines,
  labelMintLine,
  labelUpdateLines,
  parseTelemetryTimestamp,
} from "./cli";

const cliPath = new URL("./cli.ts", import.meta.url).pathname;
const CLI_PROCESS_TIMEOUT_MS = 10_000;
const CLI_TEST_TIMEOUT_MS = 15_000;

const testCli = (name: string, fn: () => void | Promise<unknown>): void => {
  bunTest(name, fn, CLI_TEST_TIMEOUT_MS);
};

const test = bunTest;

describe("fluncle CLI parsing and JSON output", () => {
  testCli("prints version JSON", async () => {
    const result = await runCli(["version", "--json"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`{
  "ok": true,
  "currentVersion": "0.1.0",
  "message": "fluncle 0.1.0"
}
`);
  });

  testCli("rejects a --timeout that is not a number of seconds", async () => {
    const result = await runCli(["--timeout", "4m", "version", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(`{
  "code": "invalid_timeout",
  "message": "--timeout must be a number of seconds (0 disables the deadline), not \\"4m\\"",
  "ok": false
}
`);
  });

  testCli(
    "--timeout stops a command the API never answers, with exit 124 and the timeout code",
    async () => {
      const server = Bun.serve({
        fetch: () => new Promise<Response>(() => {}),
        hostname: "127.0.0.1",
        port: 0,
      });

      try {
        const result = await runCli(["tracks", "get", "trk_1234", "--json", "--timeout", "0.2"], {
          FLUNCLE_API_BASE_URL: `http://127.0.0.1:${server.port}`,
        });

        expect(result.exitCode).toBe(124);
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout)).toMatchObject({ code: "timeout", ok: false });
        expect(JSON.parse(result.stdout).message).toStartWith(
          "fluncle tracks get trk_1234 stopped after 0.2 s",
        );
      } finally {
        await server.stop(true);
      }
    },
  );

  testCli(
    "a token lookup that outlives the deadline still exits 124 with the timeout code",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "fluncle-cli-op-"));

      try {
        const op = join(dir, "op");
        writeFileSync(op, "#!/bin/sh\nsleep 0.4\nprintf tok\n");
        chmodSync(op, 0o755);

        const result = await runCli(["--timeout", "0.1", "admin", "labels", "list", "--json"], {
          FLUNCLE_API_TOKEN_REF: "op://$FLUNCLE_1PASSWORD_ENV_ITEM/token",
          HOME: dir,
          NODE_ENV: "development",
          PATH: `${dir}:${process.env.PATH ?? ""}`,
        });

        expect(result.exitCode).toBe(124);
        expect(JSON.parse(result.stdout)).toEqual({
          code: "timeout",
          message:
            "fluncle admin labels list stopped after 0.1 s. Set --timeout or FLUNCLE_TIMEOUT in seconds (0 disables the deadline).",
          ok: false,
        });
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );

  testCli("FLUNCLE_TIMEOUT applies when no --timeout is given", async () => {
    const server = Bun.serve({
      fetch: () => new Promise<Response>(() => {}),
      hostname: "127.0.0.1",
      port: 0,
    });

    try {
      const result = await runCli(["tracks", "get", "trk_1234"], {
        FLUNCLE_API_BASE_URL: `http://127.0.0.1:${server.port}`,
        FLUNCLE_TIMEOUT: "0.2",
      });

      expect(result.exitCode).toBe(124);
      expect(result.stdout).toBe("");
      expect(result.stderr).toStartWith("fluncle tracks get trk_1234 stopped after 0.2 s");
    } finally {
      await server.stop(true);
    }
  });

  testCli("keeps validation failures as JSON when --json is present", async () => {
    const result = await runCli(["tracks", "get", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`{
  "code": "error",
  "message": "Missing id. Usage: fluncle tracks get <track_id|log_id> [--json]",
  "ok": false
}
`);
  });

  testCli("preserves the recent alias and limit validation before fetching", async () => {
    const result = await runCli(["list", "--limit", "0", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`{
  "code": "error",
  "message": "Limit must be an integer between 1 and 100",
  "ok": false
}
`);
  });

  testCli("recent requests only one finding for --limit 1", async () => {
    const requests: string[] = [];
    const track = { trackId: "first" };

    await withStubApi(
      (_req, url) => {
        requests.push(url.pathname + url.search);
        return Response.json({ nextCursor: "more", totalCount: 2, tracks: [track] });
      },
      async (baseUrl) => {
        const result = await runCli(["recent", "--limit", "1", "--json"], {
          FLUNCLE_API_BASE_URL: baseUrl,
        });

        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ ok: true, tracks: [track] });
        expect(requests).toEqual(["/api/v1/findings?limit=1"]);
      },
    );
  });

  testCli("recent follows cursors and caps the last page at the remaining count", async () => {
    const first = [
      ...Array.from({ length: 47 }, (_, i) => ({ trackId: String(i) })),
      { id: "mix", type: "mixtape" },
    ];
    const last = { trackId: "last" };
    const requests: Record<string, string>[] = [];

    await withStubApi(
      (_req, url) => {
        requests.push(Object.fromEntries(url.searchParams));
        if (requests.length === 1) {
          return Response.json({ nextCursor: "a+/=", totalCount: 50, tracks: first });
        }
        return Response.json({ totalCount: 50, tracks: [last, { trackId: "extra" }] });
      },
      async (baseUrl) => {
        const result = await runCli(["recent", "--limit", "49", "--json"], {
          FLUNCLE_API_BASE_URL: baseUrl,
        });

        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ ok: true, tracks: [...first, last] });
        expect(requests).toEqual([{ limit: "48" }, { cursor: "a+/=", limit: "1" }]);
      },
    );
  });

  testCli("admin tracks queue validates --limit before fetching", async () => {
    const result = await runCli(["admin", "tracks", "queue", "--limit", "0", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Limit must be an integer between 1 and 100");
  });

  testCli("admin tracks vehicles validates --limit before fetching", async () => {
    const result = await runCli(["admin", "tracks", "vehicles", "--limit", "0", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Limit must be an integer between 1 and 100");
  });

  testCli(
    "catalogue crawl rejects --phase-file combined with --dry-run before reading the file",
    async () => {
      const result = await runCli([
        "admin",
        "catalogue",
        "crawl",
        "--phase-file",
        "/does/not/exist",
        "--dry-run",
        "--json",
      ]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("--phase-file cannot be combined with --dry-run");
      expect(result.stdout).not.toContain("ENOENT");
    },
  );

  describe("output into a kernel pipe", () => {
    const labels = Array.from({ length: 400 }, (_, index) => ({
      name: `Pipe Label ${index}`,
      seedState: "undecided",
      slug: `pipe-label-${index}`,
      sourceNote: "n".repeat(400),
    }));
    const listArgs = ["admin", "labels", "list", "--seed-state", "undecided", "--json"];

    testCli("delivers output larger than the 64 KiB pipe buffer in full", async () => {
      await withStubApi(
        () => Response.json({ labels, ok: true }),
        async (baseUrl) => {
          const result = await runCliIntoKernelPipe(listArgs, baseUrl, "immediately");

          expect(result.exitCode).toBe(0);
          expect(Buffer.byteLength(result.received)).toBeGreaterThan(64 * 1024);
          expect(JSON.parse(result.received)).toEqual({ labels });
        },
      );
    });

    testCli(
      "exits 124 at the deadline when the reader drains only after the CLI exits",
      async () => {
        await withStubApi(
          () => Response.json({ labels, ok: true }),
          async (baseUrl) => {
            const result = await runCliIntoKernelPipe(
              ["--timeout", "0.5", ...listArgs],
              baseUrl,
              "after-exit",
            );

            expect(result.exitCode).toBe(124);
          },
        );
      },
    );

    testCli(
      "a write blocked on a full pipe stops at the deadline and keeps what it delivered",
      async () => {
        const deadline = new URL("./deadline.ts", import.meta.url).pathname;
        const output = new URL("./output.ts", import.meta.url).pathname;
        const script = [
          `import { armDeadline, fireIfPastDeadline } from ${JSON.stringify(deadline)};`,
          `import { printJson, routeConsoleThroughBlockingWrites } from ${JSON.stringify(output)};`,
          `routeConsoleThroughBlockingWrites(() => fireIfPastDeadline("waiting for the stdout reader to take the output"));`,
          `armDeadline(process.stdout.isTTY ? 0 : 0.5, { command: "admin labels list", json: true });`,
          `printJson({ labels: Array.from({ length: ${labels.length} }, (_, index) => ({ name: \`Pipe Label \${index}\`, seedState: "undecided", slug: \`pipe-label-\${index}\`, sourceNote: "n".repeat(400) })), ok: true });`,
        ].join("\n");

        const result = await runIntoKernelPipe([process.execPath, "-e", script], {}, "after-exit");

        expect(result.exitCode).toBe(124);
        expect(result.received.startsWith('{\n  "labels": [')).toBe(true);
        expect(Buffer.byteLength(result.received)).toBeLessThan(
          Buffer.byteLength(JSON.stringify({ labels, ok: true }, null, 2)),
        );
      },
    );
  });

  testCli("admin labels update requires a ruling or a scoped re-walk before fetching", async () => {
    const result = await runCli(["admin", "labels", "update", "test-label", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Pass --seed-state enabled|disabled|undecided or --rewalk");
  });

  testCli("admin labels update rejects an invalid supplied ruling even with --rewalk", async () => {
    const result = await runCli([
      "admin",
      "labels",
      "update",
      "test-label",
      "--seed-state",
      "maybe",
      "--rewalk",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Pass --seed-state enabled|disabled|undecided");
  });

  test("admin labels update uses distinct, literal scoped-arm copy", () => {
    expect(
      labelUpdateLines(
        { name: "Test Label", seedState: "disabled", slug: "test-label" },
        { rewalk: true },
      ),
    ).toEqual([
      "Test Label (test-label) → scoped re-walk armed.",
      "  The next crawl rechecks its MusicBrainz releases.",
    ]);
  });

  test("admin labels mint leads with the outcome and names the identity it folded on", () => {
    expect(
      labelMintLine(
        {
          mbLabelId: "4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2",
          name: "Med School",
          seedState: "enabled",
          slug: "med-school",
        },
        "minted",
        "4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2",
      ),
    ).toBe(
      "MINTED — Med School (med-school), MusicBrainz 4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2, seed state ENABLED.",
    );

    expect(
      labelMintLine(
        { mbLabelId: null, name: "Med School", seedState: "undecided", slug: "med-school" },
        "known",
        "4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2",
      ),
    ).toBe(
      "ALREADY KNOWN — Med School (med-school), MusicBrainz 4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2, seed state UNDECIDED.",
    );
  });

  test("admin labels mint names the identity a take-over replaced and what it dropped", () => {
    expect(
      labelMintLine(
        {
          mbLabelId: "4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2",
          name: "Med School",
          seedState: "enabled",
          slug: "med-school",
        },
        "taken_over",
        "4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2",
        {
          clearedFacts: ["discogsLabelId", "imageKey"],
          droppedRules: 1,
          previousMbLabelId: "9f1d3c7e-2b1a-4d5f-8c6e-0a1b2c3d4e5f",
          rearmedSeedNode: true,
          retiredFrontierNodes: 1,
        },
      ),
    ).toBe(
      "TAKEN OVER — Med School (med-school), MusicBrainz 4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2, seed state ENABLED.\n" +
        "  replaced MusicBrainz 9f1d3c7e-2b1a-4d5f-8c6e-0a1b2c3d4e5f · 1 artist rule dropped · cleared discogsLabelId, imageKey · retired the old crawl node · re-armed the seed.",
    );

    expect(
      labelMintLine(
        {
          mbLabelId: "4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2",
          name: "Med School",
          seedState: "undecided",
          slug: "med-school",
        },
        "taken_over",
        "4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2",
        {
          clearedFacts: [],
          droppedRules: 0,
          previousMbLabelId: "9f1d3c7e-2b1a-4d5f-8c6e-0a1b2c3d4e5f",
          rearmedSeedNode: false,
          retiredFrontierNodes: 0,
        },
      ),
    ).toBe(
      "TAKEN OVER — Med School (med-school), MusicBrainz 4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2, seed state UNDECIDED.\n" +
        "  replaced MusicBrainz 9f1d3c7e-2b1a-4d5f-8c6e-0a1b2c3d4e5f · 0 artist rules dropped.",
    );
  });

  testCli("admin labels mint rejects an invalid supplied ruling before fetching", async () => {
    const result = await runCli([
      "admin",
      "labels",
      "mint",
      "4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2",
      "--seed-state",
      "maybe",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Pass --seed-state enabled|disabled|undecided");
  });

  testCli("admin labels mint takes --take-over as a value option, not a positional", async () => {
    const result = await runCli([
      "admin",
      "labels",
      "mint",
      "4cbb2ba1-4e0a-4a6e-8f3d-5e17a4c0a1f2",
      "--take-over",
      "   ",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Pass --take-over <slug>");
  });

  testCli("admin labels mint rejects a slug where an MBID belongs, before fetching", async () => {
    const result = await runCli(["admin", "labels", "mint", "med-school", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("MusicBrainz label MBID");
  });

  testCli("artist rule commands validate mutation inputs before fetching", async () => {
    const invalidMbid = await runCli([
      "admin",
      "artists",
      "rule",
      "not-an-mbid",
      "--verdict",
      "allow",
      "--json",
    ]);
    const invalidVerdict = await runCli([
      "admin",
      "artists",
      "rule",
      "12345678-1234-1234-1234-123456789abc",
      "--verdict",
      "skip",
      "--json",
    ]);
    const missingFile = await runCli([
      "admin",
      "labels",
      "artists",
      "test-label",
      "--replace",
      "--json",
    ]);
    const strayFile = await runCli([
      "admin",
      "labels",
      "artists",
      "test-label",
      "--rules-file",
      "/does/not/matter.json",
      "--json",
    ]);

    expect(invalidMbid.stdout).toContain("Artist MBID must be a MusicBrainz artist MBID");
    expect(invalidVerdict.stdout).toContain("Pass --verdict allow|block");
    expect(missingFile.stdout).toContain("Pass --rules-file <json> with --replace");
    expect(strayFile.stdout).toContain("Pass --replace with --rules-file");
    for (const result of [invalidMbid, invalidVerdict, missingFile, strayFile]) {
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("");
    }
  });

  test("artist rules render as a human table and keep the boundary clause exact", () => {
    const lines = artistRuleLines([
      {
        artistMbid: "12345678-1234-1234-1234-123456789abc",
        artistName: "Test Artist",
        artistSpotifyId: null,
        checkedAt: null,
        createdAt: "2026-08-01T00:00:00.000Z",
        id: "arl_test",
        resolvedMbid: null,
        resolvedName: null,
        updatedAt: "2026-08-01T00:00:00.000Z",
        verdict: "allow",
      },
    ]);

    expect(lines[0]).toContain("ID");
    expect(lines[0]).toContain("VERDICT");
    expect(lines[2]).toContain("arl_test");
    expect(lines[2]).toContain("Test Artist");
    expect(lines[2]).toContain("unresolved");
    expect(ARTIST_RULE_BOUNDARY).toBe(
      "Rules change what the next crawl takes. Everything already here stays.",
    );
  });

  test("the unmatched lens row carries the verdict and the attempt instant", () => {
    const line = unmatchedRowLine({
      artists: ["Test Artist"],
      captureStatus: "unmatched",
      sourceAudioAttemptedAt: "2026-07-14T00:00:00Z",
      title: "Test Track",
    });

    expect(line).toContain("unmatched");
    expect(line).toContain("Test Artist — Test Track");
    expect(line).toContain("last tried 2026-07-14T00:00:00Z");
  });

  test("an unmatched row an older server sends without the stamp still renders honestly", () => {
    const absent = unmatchedRowLine({
      artists: ["Test Artist"],
      captureStatus: "unmatched",
      title: "Test Track",
    });
    const nulled = unmatchedRowLine({
      artists: ["Test Artist"],
      captureStatus: null,
      sourceAudioAttemptedAt: null,
      title: "Test Track",
    });

    expect(absent).toContain("never tried");
    expect(nulled).toContain("never tried");
    expect(nulled.startsWith("unmatched")).toBe(true);
  });

  testCli("admin telemetry validates its page cap before fetching", async () => {
    const result = await runCli(["admin", "telemetry", "read", "--limit", "101", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Limit must be an integer between 1 and 100");
  });

  testCli("admin receipts exposes read-only reconciliation and bounded repair", async () => {
    const result = await runCli(["admin", "receipts", "--help"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("get");
    expect(result.stdout).toContain("reconcile");
    expect(result.stdout).toContain("repair");
  });

  testCli("admin receipts validates repair bounds before fetching", async () => {
    const result = await runCli([
      "admin",
      "receipts",
      "repair",
      "--stale-before",
      "2026-08-26T10:00:00.000Z",
      "--limit",
      "101",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("--limit must be a whole number from 1 through 100");
  });

  testCli("admin artifacts exposes the complete consumer lifecycle", async () => {
    const result = await runCli(["admin", "artifacts", "--help"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("register");
    expect(result.stdout).toContain("bootstrap-checkpoint");
    expect(result.stdout).toContain("activate");
    expect(result.stdout).toContain("list");
    expect(result.stdout).toContain("checkpoint");
    expect(result.stdout).toContain("inactivate");
    expect(result.stdout).toContain("compact");
  });

  testCli(
    "admin artifacts rejects unknown contracts and over-cap pages before fetching",
    async () => {
      const contract = await runCli([
        "admin",
        "artifacts",
        "register",
        "goal-g",
        "--contract",
        "sonar.track@2/1",
        "--json",
      ]);
      const limit = await runCli([
        "admin",
        "artifacts",
        "list",
        "goal-g",
        "--limit",
        "501",
        "--json",
      ]);

      expect(contract.exitCode).toBe(1);
      expect(contract.stdout).toContain("Unsupported artifact contract");
      expect(limit.exitCode).toBe(1);
      expect(limit.stdout).toContain("between 1 and 500");
    },
  );

  testCli("admin telemetry keeps derived --ok a closed true/false filter", async () => {
    const result = await runCli(["admin", "telemetry", "read", "--ok", "yes", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("--ok must be true or false");
  });

  testCli("admin telemetry rejects an inverted time window before fetching", async () => {
    const result = await runCli([
      "admin",
      "telemetry",
      "read",
      "--since",
      "2026-07-30T20:00:00.000Z",
      "--until",
      "2026-07-30T19:00:00.000Z",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("--since must be before or equal to --until");
  });

  testCli("admin telemetry exposes every read filter and pagination control", async () => {
    const result = await runCli(["admin", "telemetry", "read", "--help"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--unit <unit>");
    expect(result.stdout).toContain("--since <iso|age>");
    expect(result.stdout).toContain("--until <iso>");
    expect(result.stdout).toContain("--ok <true|false>");
    expect(result.stdout).toContain("--liar");
    expect(result.stdout).toContain("--blind");
    expect(result.stdout).toContain("--missing-field <name>");
    expect(result.stdout).toContain("--missing");
    expect(result.stdout).toContain("--cursor <cursor>");
    expect(result.stdout).toContain("RUNS always counts every run");
    expect(result.stdout).toContain("top-level ok        Request acknowledgement only");
    expect(result.stdout).toContain("rows[].ok           Worker's derived verdict");
    expect(result.stdout).toContain("missingRoster[]");
  });

  test("admin telemetry accepts the bounded relative --since grammar without rewriting it", () => {
    expect(parseTelemetryTimestamp("90m", "--since")).toBe("90m");
    expect(parseTelemetryTimestamp("24h", "--since")).toBe("24h");
    expect(parseTelemetryTimestamp("3650d", "--since")).toBe("3650d");
    expect(parseTelemetryTimestamp("520w", "--since")).toBe("520w");
    expect(parseTelemetryTimestamp("87600h", "--since")).toBe("87600h");
  });

  test("admin telemetry rejects unsafe relative windows and local-time timestamps", () => {
    for (const value of ["0h", "1.5h", "-1h", "24H", "24 h", "1s", "3651d", "87601h"]) {
      expect(() => parseTelemetryTimestamp(value, "--since")).toThrow();
    }

    expect(() => parseTelemetryTimestamp("2026-07-30 18:00", "--since")).toThrow(
      "explicit ISO-8601 instant",
    );
    expect(() => parseTelemetryTimestamp("2026-02-30T18:00:00Z", "--since")).toThrow(
      "explicit ISO-8601 instant",
    );
    expect(() => parseTelemetryTimestamp("24h", "--until")).toThrow("explicit ISO-8601 instant");
    expect(parseTelemetryTimestamp("2026-07-30T18:00Z", "--since")).toBe(
      "2026-07-30T18:00:00.000Z",
    );
    expect(parseTelemetryTimestamp("2024-02-29T18:00Z", "--since")).toBe(
      "2024-02-29T18:00:00.000Z",
    );
    expect(parseTelemetryTimestamp("2026-07-30T20:00:00+02:00", "--since")).toBe(
      "2026-07-30T18:00:00.000Z",
    );
  });

  testCli("admin telemetry requires a value for --missing-field before fetching", async () => {
    const result = await runCli(["admin", "telemetry", "read", "--missing-field", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Did you forget to specify the option argument");
  });

  testCli(
    "admin telemetry keeps the missing-roster view distinct from evidence filters",
    async () => {
      const result = await runCli(["admin", "telemetry", "read", "--missing", "--liar", "--json"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("--missing cannot be combined");
    },
  );

  testCli(
    "admin telemetry validates the closed --missing-field vocabulary before fetching",
    async () => {
      const result = await runCli([
        "admin",
        "telemetry",
        "read",
        "--missing-field",
        "vendor_calls",
        "--json",
      ]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(
        "--missing-field must be one of: checked, errors, expected_interval_ms, produced, queue_depth",
      );
    },
  );

  testCli("admin tracks enrich --queue validates --limit before fetching", async () => {
    const result = await runCli(["admin", "tracks", "enrich", "--queue", "--limit", "0", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Limit must be an integer between 1 and 100");
  });

  testCli("admin tracks capture-audio --queue validates --limit before fetching", async () => {
    const result = await runCli([
      "admin",
      "tracks",
      "capture-audio",
      "--queue",
      "--limit",
      "0",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Limit must be an integer between 1 and 100");
  });

  testCli(
    "admin tracks capture-audio requires --queue (a worklist view, no single-track form)",
    async () => {
      const result = await runCli(["admin", "tracks", "capture-audio", "--json"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("worklist view");
      expect(result.stderr).toContain("capture-audio --queue");
    },
  );

  testCli("admin tracks group lists the queue + pipeline subcommands", async () => {
    const tracksHelp = await runCli(["admin", "tracks", "--help"]);

    expect(tracksHelp.exitCode).toBe(0);

    expect(tracksHelp.stdout).toContain("enrich");

    expect(tracksHelp.stdout).toContain("capture-audio");
    expect(tracksHelp.stdout).not.toContain("enrich-queue");
    expect(tracksHelp.stdout).not.toContain("enrich-sweep");
    expect(tracksHelp.stdout).not.toContain("context-queue");
    expect(tracksHelp.stdout).not.toContain("observe-queue");
    expect(tracksHelp.stdout).toContain("queue");
    expect(tracksHelp.stdout).toContain("publish");
    expect(tracksHelp.stdout).toContain("vehicles");

    expect(tracksHelp.stdout).toContain("context");
    expect(tracksHelp.stdout).toContain("observe");
  });

  testCli("admin tracks video requires a footage cut before any upload", async () => {
    const result = await runCli([
      "admin",
      "tracks",
      "video",
      "004.7.2I",
      "--dir",
      "/tmp/fluncle-no-such-bundle",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`{
  "code": "error",
  "message": "A footage cut is required (--footage <file>, or --dir containing footage.mp4). Pass --allow-partial for a deliberate partial refresh (e.g. poster-only), or upload plates alone (--plate/--plate-background) for the plate-lane pre-upload.",
  "ok": false
}
`);
  });

  testCli("the singular `admin track` group alias is gone", async () => {
    const result = await runCli([
      "admin",
      "track",
      "video",
      "004.7.2I",
      "--dir",
      "/tmp/fluncle-no-such-bundle",
      "--json",
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain("A footage cut is required");
  });

  testCli("admin tracks observe requires a script before any render", async () => {
    const result = await runCli(["admin", "tracks", "observe", "004.7.2I", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: fluncle admin tracks observe");
  });

  testCli("admin tracks observe takes a --duration-target-sec from 5 to 90 only", async () => {
    const observe = (sec: string) =>
      runCli([
        "admin",
        "tracks",
        "observe",
        "004.7.2I",
        "--script",
        "A line.",
        "--duration-target-sec",
        sec,
        "--json",
      ]);
    const rangeError = "--duration-target-sec must be a whole number from 5 to 90";

    for (const sec of ["4", "91"]) {
      const result = await observe(sec);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(rangeError);
    }

    for (const sec of ["5", "90"]) {
      const result = await observe(sec);

      expect(result.stdout).not.toContain(rangeError);
    }
  });

  testCli("admin tracks context requires an id before any fetch", async () => {
    const result = await runCli(["admin", "tracks", "context", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: fluncle admin tracks context");
  });

  testCli("admin tracks get requires an id before any lookup", async () => {
    const result = await runCli(["admin", "tracks", "get", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`{
  "code": "error",
  "message": "Missing id. Usage: fluncle admin tracks get <track_id|log_id> [--json]",
  "ok": false
}
`);
  });

  testCli("admin tracks requeue-video requires an id before any clear", async () => {
    const result = await runCli(["admin", "tracks", "requeue-video", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: fluncle admin tracks requeue-video");
  });

  testCli("admin tracks pin-source requires an id before any pin", async () => {
    const result = await runCli([
      "admin",
      "tracks",
      "pin-source",
      "--upload",
      "dQw4w9WgXcQ",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: fluncle admin tracks pin-source");
  });

  testCli("admin tracks pin-source requires --upload or --clear, never both", async () => {
    const missing = await runCli(["admin", "tracks", "pin-source", "004.7.2I", "--json"]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toContain("Missing --upload");

    const both = await runCli([
      "admin",
      "tracks",
      "pin-source",
      "004.7.2I",
      "--upload",
      "dQw4w9WgXcQ",
      "--clear",
      "--json",
    ]);
    expect(both.exitCode).toBe(1);
    expect(both.stdout).toContain("either --upload or --clear");
  });

  testCli(
    "admin tracks pin-source --allow-duration-mismatch is a boolean flag that rides a pin only",
    async () => {
      const noId = await runCli([
        "admin",
        "tracks",
        "pin-source",
        "--allow-duration-mismatch",
        "--upload",
        "dQw4w9WgXcQ",
        "--json",
      ]);
      expect(noId.exitCode).toBe(1);
      expect(noId.stdout).toContain("Missing id");
      expect(noId.stdout).toContain("[--allow-duration-mismatch]");

      const withClear = await runCli([
        "admin",
        "tracks",
        "pin-source",
        "004.7.2I",
        "--clear",
        "--allow-duration-mismatch",
        "--json",
      ]);
      expect(withClear.exitCode).toBe(1);
      expect(withClear.stdout).toContain("--allow-duration-mismatch rides a pin, not --clear");
    },
  );

  testCli("admin tracks context --queue validates --limit before fetching", async () => {
    const result = await runCli([
      "admin",
      "tracks",
      "context",
      "--queue",
      "--limit",
      "0",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Limit must be an integer between 1 and 100");
  });

  testCli("admin tracks observe --queue validates --limit before fetching", async () => {
    const result = await runCli([
      "admin",
      "tracks",
      "observe",
      "--queue",
      "--limit",
      "0",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Limit must be an integer between 1 and 100");
  });

  testCli("admin tracks queue accepts the --has-observation filter", async () => {
    const result = await runCli([
      "admin",
      "tracks",
      "queue",
      "--has-observation",
      "--limit",
      "0",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Limit must be an integer between 1 and 100");
  });

  testCli("the --has-context no-op flag is gone from admin tracks queue", async () => {
    const result = await runCli(["admin", "tracks", "queue", "--has-context", "--json"]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toContain("Unknown option '--has-context'");
  });

  testCli("admin tracks publish resolves; the old flat admin add alias is gone", async () => {
    const canonical = await runCli(["admin", "tracks", "publish", "--json"]);
    const removed = await runCli(["admin", "add", "--json"]);

    expect(canonical.exitCode).toBe(1);
    expect(canonical.stdout).toContain("Missing Spotify track URL");

    expect(removed.exitCode).not.toBe(0);
    expect(removed.stdout).not.toContain("Missing Spotify track URL");
  });

  testCli("admin tracks preview resolves; the old preview-archive name is gone", async () => {
    const canonical = await runCli(["admin", "tracks", "preview", "--json"]);
    const removed = await runCli(["admin", "tracks", "preview-archive", "--json"]);

    expect(canonical.exitCode).toBe(1);
    expect(canonical.stdout).toContain("Usage: fluncle admin tracks preview");

    expect(removed.exitCode).toBe(1);
    expect(removed.stdout).not.toContain("Usage: fluncle admin tracks preview");
  });

  testCli("keeps root help listener-facing", async () => {
    const result = await runCli([]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.startsWith(`\n${fluncleAsciiLogo}`)).toBe(true);
    expect(result.stdout).toContain("recent|list [options]");
    expect(result.stdout).toContain("submit [searchOrSpotifyUrl...]");
    expect(result.stdout).toContain("fluncle version [--check] [--json]");
    expect(result.stdout).toContain("Fluncle elsewhere:");
    expect(result.stdout).toContain("https://www.tiktok.com/@fluncle");
    expect(result.stdout).not.toContain("admin");
    expect(result.stdout).not.toContain("[unexpected");
    expect(result.stdout).not.toContain("[extra");
    expect(result.stdout).not.toContain("Operator:");
  });

  testCli("sets root help in sentence case, the tagline included", async () => {
    const result = await runCli([]);

    expect(result.stdout).toContain(`\n${fluncleTagline}\n`);
    expect(result.stdout).toContain("Display help for command");
    expect(result.stdout).not.toContain("drum & bass bangers");
    expect(result.stdout).not.toContain("display help");
  });

  testCli("about prints the wordmark, the intro, and the grouped link map", async () => {
    const result = await runCli(["about"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(fluncleAsciiLogo);
    expect(result.stdout).toContain("Drum & bass bangers from another dimension");
    expect(result.stdout).toContain("I'm Fluncle.");

    expect(result.stdout).not.toContain("!");

    expect(result.stdout).toContain("Where to listen:");
    expect(result.stdout).toContain("Follow the crew:");
    expect(result.stdout).toContain("The mothership:");
    expect(result.stdout).toContain("For the nerds:");
    expect(result.stdout).toContain("https://open.spotify.com/playlist/1m5LADqpLjiBERdtqrIiL0");
    expect(result.stdout).toContain("https://www.mixcloud.com/fluncle/");
    expect(result.stdout).toContain("https://galaxy.fluncle.com");
    expect(result.stdout).toContain("ssh rave.fluncle.com");
    expect(result.stdout).toContain("SSH (the rave terminal)");
    expect(result.stdout).not.toContain("this terminal");
    expect(result.stdout).toContain("https://github.com/mauricekleine/fluncle");
  });

  testCli("admin newsletter draft requires a content payload before any API call", async () => {
    const result = await runCli(["admin", "newsletter", "draft", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("missing_content");
  });

  testCli("admin newsletter update requires an id before any API call", async () => {
    const result = await runCli(["admin", "newsletter", "update", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: fluncle admin newsletter update");
  });

  testCli("admin newsletter send requires an id before any API call", async () => {
    const result = await runCli(["admin", "newsletter", "send", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: fluncle admin newsletter send");
  });

  testCli("admin newsletter delete requires an id before any API call", async () => {
    const result = await runCli(["admin", "newsletter", "delete", "--yes", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: fluncle admin newsletter delete");
  });

  testCli("admin newsletter delete requires --yes to confirm the hard delete", async () => {
    const result = await runCli(["admin", "newsletter", "delete", "some-id", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("--yes");
  });

  testCli(
    "admin newsletter group lists its draft/update/send/list/delete subcommands",
    async () => {
      const help = await runCli(["admin", "newsletter"]);

      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain("Usage: fluncle admin newsletter");
      expect(help.stdout).toContain("draft");
      expect(help.stdout).toContain("update");
      expect(help.stdout).toContain("send");
      expect(help.stdout).toContain("list");
      expect(help.stdout).toContain("delete");
    },
  );

  testCli("about takes no positional argument", async () => {
    const result = await runCli(["about", "extra"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Unexpected argument 'extra'");
  });

  testCli("supports help commands at root and admin levels", async () => {
    const rootHelp = await runCli(["help"]);
    const adminDefault = await runCli(["admin"]);
    const adminHelp = await runCli(["admin", "help"]);

    expect(rootHelp.exitCode).toBe(0);
    expect(rootHelp.stdout.startsWith(`\n${fluncleAsciiLogo}`)).toBe(true);
    expect(rootHelp.stdout).toContain("Usage: fluncle [options] [command]");
    expect(rootHelp.stdout).not.toContain("Operator:");

    expect(adminDefault.exitCode).toBe(0);
    expect(adminDefault.stdout).not.toContain(fluncleAsciiLogo);
    expect(adminDefault.stdout).toContain("Usage: fluncle admin [options] [command]");

    expect(adminHelp.exitCode).toBe(0);
    expect(adminHelp.stderr).toBe("");
    expect(adminHelp.stdout).not.toContain(fluncleAsciiLogo);
    expect(adminHelp.stdout).toContain("Usage: fluncle admin [options] [command]");

    expect(adminHelp.stdout).toContain("tracks");
    expect(adminHelp.stdout).toContain("submissions");
    expect(adminHelp.stdout).toContain("backfills");

    expect(adminHelp.stdout).toContain("catalogue");
  });

  testCli("projection value options reach their fixed path and body", async () => {
    const requests: Array<{ body: unknown; method: string; path: string }> = [];

    await withStubApi(
      async (req, url) => {
        const body = await req.json();
        requests.push({ body, method: req.method, path: url.pathname });

        if (
          req.method === "POST" &&
          url.pathname === "/api/v1/admin/projections/public_aggregates/advance"
        ) {
          return Response.json({
            action: "audit",
            complete: false,
            ok: true,
            processed: 17,
            scheduled: 0,
            status: {},
            target: "public_aggregates",
          });
        }

        return Response.json(
          { code: "not_found", message: url.pathname, ok: false },
          { status: 404 },
        );
      },
      async (baseUrl) => {
        const env = {
          FLUNCLE_API_BASE_URL: baseUrl,
          FLUNCLE_API_TOKEN: "test-token",
        };
        const advance = await runCli(
          [
            "admin",
            "projections",
            "advance",
            "--target",
            "public_aggregates",
            "--action",
            "audit",
            "--limit",
            "17",
            "--json",
          ],
          env,
        );

        expect(advance.exitCode).toBe(0);
        expect(advance.stderr).toBe("");
        expect(JSON.parse(advance.stdout)).toMatchObject({
          action: "audit",
          processed: 17,
          scheduled: 0,
          steps: 1,
          target: "public_aggregates",
        });
      },
    );

    expect(requests).toEqual([
      {
        body: { action: "audit", limit: 17 },
        method: "POST",
        path: "/api/v1/admin/projections/public_aggregates/advance",
      },
    ]);
  });

  testCli("spotify-consumer-budget reads consumer usage and sets the selected cap", async () => {
    const requests: Array<{ body?: unknown; method: string; path: string }> = [];
    await withStubApi(
      async (req, url) => {
        requests.push({
          body: req.method === "PUT" ? await req.json() : undefined,
          method: req.method,
          path: url.pathname,
        });
        if (req.method === "GET") {
          return Response.json({
            consumerBudgets: {
              anchor: { callsSpent: 4, dailyBudget: 700 },
              artist_images: { callsSpent: 1, dailyBudget: 150 },
              public_search: { callsSpent: 2, dailyBudget: 150 },
            },
            spotifyDailyCalls: 7,
          });
        }
        return Response.json({ ok: true });
      },
      async (baseUrl) => {
        const env = { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" };
        const read = await runCli(["admin", "catalogue", "spotify-consumer-budget", "--json"], env);
        const explicitGet = await runCli(
          ["admin", "catalogue", "spotify-consumer-budget", "get", "--json"],
          env,
        );
        const set = await runCli(
          [
            "admin",
            "catalogue",
            "spotify-consumer-budget",
            "set",
            "--consumer",
            "anchor",
            "--calls",
            "42",
            "--json",
          ],
          env,
        );
        expect(read.exitCode).toBe(0);
        expect(explicitGet.exitCode).toBe(0);
        expect(JSON.parse(explicitGet.stdout)).toMatchObject({
          consumerBudgets: { anchor: { callsSpent: 4, dailyBudget: 700 } },
          ok: true,
        });
        expect(JSON.parse(read.stdout)).toMatchObject({
          consumerBudgets: { anchor: { callsSpent: 4, dailyBudget: 700 } },
          ok: true,
        });
        expect(set.exitCode).toBe(0);
        expect(JSON.parse(set.stdout)).toMatchObject({ calls: 42, consumer: "anchor", ok: true });
      },
    );
    expect(requests).toEqual([
      { body: undefined, method: "GET", path: "/api/v1/admin/catalogue/anchor/breaker" },
      { body: undefined, method: "GET", path: "/api/v1/admin/catalogue/anchor/breaker" },
      {
        body: { consumer: "anchor", dailyBudget: 42 },
        method: "PUT",
        path: "/api/v1/admin/catalogue/spotify-budget",
      },
    ]);
  });

  testCli(
    "spotify-consumer-budget validates its consumer and calls before making a request",
    async () => {
      const badConsumer = await runCli([
        "admin",
        "catalogue",
        "spotify-consumer-budget",
        "set",
        "--consumer",
        "unknown",
        "--calls",
        "5",
        "--json",
      ]);
      const badCalls = await runCli([
        "admin",
        "catalogue",
        "spotify-consumer-budget",
        "set",
        "--consumer",
        "anchor",
        "--calls",
        "1.5",
        "--json",
      ]);
      expect(badConsumer.exitCode).toBe(1);
      expect(JSON.parse(badConsumer.stdout).message).toContain("--consumer must be");
      expect(badCalls.exitCode).toBe(1);
      expect(JSON.parse(badCalls.stdout).message).toContain("--calls must be");
    },
  );

  testCli("projection advance stops after the first completing response", async () => {
    const requests: unknown[] = [];

    await withStubApi(
      async (req, url) => {
        if (
          req.method === "POST" &&
          url.pathname === "/api/v1/admin/projections/public_aggregates/advance"
        ) {
          requests.push(await req.json());
          return Response.json({
            action: "audit",
            complete: true,
            ok: true,
            processed: 4,
            scheduled: 0,
            status: { phase: "complete" },
            target: "public_aggregates",
          });
        }

        return Response.json(
          { code: "not_found", message: url.pathname, ok: false },
          { status: 404 },
        );
      },
      async (baseUrl) => {
        const result = await runCli(
          [
            "admin",
            "projections",
            "advance",
            "--target",
            "public_aggregates",
            "--action",
            "audit",
            "--limit",
            "17",
            "--max-steps",
            "5",
            "--json",
          ],
          { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" },
        );

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout)).toEqual({
          action: "audit",
          complete: true,
          ok: true,
          processed: 4,
          scheduled: 0,
          status: { phase: "complete" },
          steps: 1,
          target: "public_aggregates",
          wallStopped: false,
        });
      },
    );

    expect(requests).toEqual([{ action: "audit", includeStatus: false, limit: 17 }]);
  });

  testCli("projection advance includes aggregate totals in human output", async () => {
    await withStubApi(
      (_req, url) => {
        if (url.pathname === "/api/v1/admin/projections/artist_qualification/advance") {
          return Response.json({
            action: "repair",
            complete: false,
            ok: true,
            processed: 6,
            scheduled: 2,
            status: { phase: "running" },
            target: "artist_qualification",
          });
        }

        return Response.json(
          { code: "not_found", message: url.pathname, ok: false },
          { status: 404 },
        );
      },
      async (baseUrl) => {
        const result = await runCli(
          [
            "admin",
            "projections",
            "advance",
            "--target",
            "artist_qualification",
            "--action",
            "repair",
            "--max-steps",
            "2",
          ],
          { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" },
        );

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toBe(
          "artist_qualification repair: steps 2, processed 12, scheduled 4, more work remains.\n",
        );
      },
    );
  });

  testCli("projection advance aggregates an exhausted serial budget", async () => {
    const requests: unknown[] = [];
    let active = 0;
    let overlapped = false;
    const responses = [
      { complete: false, processed: 2, scheduled: 3 },
      { complete: false, processed: 5, scheduled: 7 },
      { complete: false, processed: 11, scheduled: 13 },
    ];

    await withStubApi(
      async (req, url) => {
        if (
          req.method === "POST" &&
          url.pathname === "/api/v1/admin/projections/track_due_work/advance"
        ) {
          active += 1;
          if (active > 1) {
            overlapped = true;
          }
          requests.push(await req.json());
          await Promise.resolve();
          const response = responses[requests.length - 1];
          active -= 1;

          if (response === undefined) {
            return Response.json(
              { code: "too_many_calls", message: "budget exceeded", ok: false },
              { status: 500 },
            );
          }

          return Response.json({
            action: "rebuild",
            ...response,
            ok: true,
            target: "track_due_work",
          });
        }

        if (req.method === "GET" && url.pathname === "/api/v1/admin/projections/status") {
          return Response.json({ ok: true, status: { phase: "final" } });
        }

        return Response.json(
          { code: "not_found", message: url.pathname, ok: false },
          { status: 404 },
        );
      },
      async (baseUrl) => {
        const result = await runCli(
          [
            "admin",
            "projections",
            "advance",
            "--target",
            "track_due_work",
            "--action",
            "rebuild",
            "--limit",
            "100",
            "--max-steps",
            "3",
            "--json",
          ],
          { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" },
        );

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout)).toEqual({
          action: "rebuild",
          complete: false,
          ok: true,
          processed: 18,
          scheduled: 23,
          status: { phase: "final" },
          steps: 3,
          target: "track_due_work",
          wallStopped: false,
        });
      },
    );

    expect(overlapped).toBe(false);
    expect(requests).toEqual([
      { action: "rebuild", includeStatus: false, limit: 100 },
      { action: "rebuild", includeStatus: false, limit: 100 },
      { action: "rebuild", includeStatus: false, limit: 100 },
    ]);
  });

  testCli("the four scheduled repair commands make no terminal status requests", async () => {
    const requests: Array<{ body?: unknown; method: string; path: string }> = [];
    const scheduledRepairs = [
      ["track_due_work", "20"],
      ["crawl_due_work", "20"],
      ["public_aggregates", "4"],
      ["artist_qualification", "4"],
    ] as const;

    await withStubApi(
      async (req, url) => {
        const body = req.method === "POST" ? await req.json() : undefined;
        requests.push({ body, method: req.method, path: url.pathname });
        if (req.method === "GET" && url.pathname === "/api/v1/admin/projections/status") {
          return Response.json({ ok: true, status: { phase: "initial" } });
        }
        const target = scheduledRepairs.find(([candidate]) =>
          url.pathname.endsWith(`/projections/${candidate}/advance`),
        )?.[0];
        if (req.method === "POST" && target !== undefined) {
          return Response.json({
            action: "repair",
            complete: true,
            ok: true,
            processed: 1,
            scheduled: 0,
            target,
          });
        }
        return Response.json(
          { code: "not_found", message: url.pathname, ok: false },
          { status: 404 },
        );
      },
      async (baseUrl) => {
        const env = { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" };
        const initial = await runCli(["admin", "projections", "get", "--json"], env);
        expect(initial.exitCode).toBe(0);

        for (const [target, maxSteps] of scheduledRepairs) {
          const result = await runCli(
            [
              "admin",
              "projections",
              "advance",
              "--target",
              target,
              "--action",
              "repair",
              "--limit",
              "500",
              "--max-steps",
              maxSteps,

              "--wall-ms",
              "30000",
              "--no-terminal-status",
              "--json",
            ],
            env,
          );
          expect(result.exitCode).toBe(0);
          expect(result.stderr).toBe("");
          expect(JSON.parse(result.stdout)).toEqual({
            action: "repair",
            complete: true,
            ok: true,
            processed: 1,
            scheduled: 0,
            steps: 1,
            target,
            wallStopped: false,
          });
        }
      },
    );

    expect(requests).toEqual([
      { body: undefined, method: "GET", path: "/api/v1/admin/projections/status" },
      ...scheduledRepairs.map(([target]) => ({
        body: { action: "repair", includeStatus: false, limit: 500 },
        method: "POST",
        path: `/api/v1/admin/projections/${target}/advance`,
      })),
    ]);
  });

  testCli("terminal-status omission accepts only JSON repair automation", async () => {
    const rebuild = await runCli([
      "admin",
      "projections",
      "advance",
      "--target",
      "track_due_work",
      "--action",
      "rebuild",
      "--no-terminal-status",
      "--json",
    ]);
    const humanRepair = await runCli([
      "admin",
      "projections",
      "advance",
      "--target",
      "track_due_work",
      "--action",
      "repair",
      "--no-terminal-status",
    ]);

    for (const result of [rebuild, humanRepair]) {
      expect(result.exitCode).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain(
        "--no-terminal-status requires --action repair and --json",
      );
    }
  });

  testCli("rejects invalid max-steps values before transport", async () => {
    let requests = 0;
    const invalidValues = ["0", "1.5", "101", "9007199254740992"];

    await withStubApi(
      () => {
        requests += 1;
        return Response.json(
          { code: "unexpected_request", message: "transport reached", ok: false },
          { status: 500 },
        );
      },
      async (baseUrl) => {
        for (const maxSteps of invalidValues) {
          const result = await runCli(
            [
              "admin",
              "projections",
              "advance",
              "--target",
              "track_due_work",
              "--action",
              "repair",
              "--max-steps",
              maxSteps,
              "--json",
            ],
            { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" },
          );

          expect(result.exitCode).toBe(1);
          expect(result.stderr).toBe("");
          expect(result.stdout).toContain("--max-steps");
        }
      },
    );

    expect(requests).toBe(0);
  });

  testCli("projection advance stops on the first API error without retrying", async () => {
    const requests: unknown[] = [];

    await withStubApi(
      async (req, url) => {
        if (
          req.method === "POST" &&
          url.pathname === "/api/v1/admin/projections/crawl_due_work/advance"
        ) {
          requests.push(await req.json());
          if (requests.length === 1) {
            return Response.json({
              action: "repair",
              complete: false,
              ok: true,
              processed: 1,
              scheduled: 1,
              status: { phase: "first" },
              target: "crawl_due_work",
            });
          }

          return Response.json(
            { code: "first_projection_error", message: "first failure", ok: false },
            { status: 503 },
          );
        }

        return Response.json(
          { code: "not_found", message: url.pathname, ok: false },
          { status: 404 },
        );
      },
      async (baseUrl) => {
        const result = await runCli(
          [
            "admin",
            "projections",
            "advance",
            "--target",
            "crawl_due_work",
            "--action",
            "repair",
            "--max-steps",
            "5",
            "--json",
          ],
          { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" },
        );

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout)).toEqual({
          code: "first_projection_error",
          message: "first failure",
          ok: false,
        });
      },
    );

    expect(requests).toEqual([
      { action: "repair", includeStatus: false, limit: 100 },
      { action: "repair", includeStatus: false, limit: 100 },
    ]);
  });
});

describe("sweep commands surface partial failure", () => {
  const oneFinding = {
    analyzedFrom: "preview",
    artists: ["Test Artist"],
    bpm: 174,
    key: "8A",
    logId: "001.1.AA",
    sourceAudioKey: null,
    title: "Test Banger",
    trackId: "t1",
    type: "track",
  };

  testCli(
    "requeue-analysis --json dry-run with nothing failed keeps ok:true and exit 0",
    async () => {
      await withStubApi(
        (req, url) => {
          if (req.method === "GET" && url.pathname === "/api/v1/admin/tracks") {
            return Response.json({ totalCount: 1, tracks: [oneFinding] });
          }

          return Response.json(
            { code: "not_found", message: url.pathname, ok: false },
            { status: 404 },
          );
        },
        async (baseUrl) => {
          const result = await runCli(["admin", "tracks", "requeue-analysis", "--json"], {
            FLUNCLE_API_BASE_URL: baseUrl,
            FLUNCLE_API_TOKEN: "test-token",
          });

          expect(result.exitCode).toBe(0);
          const payload = JSON.parse(result.stdout) as Record<string, unknown>;
          expect(payload.ok).toBe(true);
          expect(payload.failedCount).toBe(0);
          expect(payload.applied).toBe(false);
          expect(payload.scanned).toBe(1);
        },
      );
    },
  );

  testCli(
    "requeue-analysis --apply --json with a failed flip reports ok:false, failedCount, exit 1",
    async () => {
      await withStubApi(
        (req, url) => {
          if (req.method === "GET" && url.pathname === "/api/v1/admin/tracks") {
            return Response.json({ totalCount: 1, tracks: [oneFinding] });
          }

          if (req.method === "PATCH" && url.pathname === "/api/v1/admin/tracks/t1") {
            return Response.json(
              { code: "boom", message: "update exploded", ok: false },
              { status: 500 },
            );
          }

          return Response.json(
            { code: "not_found", message: url.pathname, ok: false },
            { status: 404 },
          );
        },
        async (baseUrl) => {
          const result = await runCli(
            ["admin", "tracks", "requeue-analysis", "--apply", "--json"],
            {
              FLUNCLE_API_BASE_URL: baseUrl,
              FLUNCLE_API_TOKEN: "test-token",
            },
          );

          expect(result.exitCode).toBe(1);
          const payload = JSON.parse(result.stdout) as Record<string, unknown>;
          expect(payload.ok).toBe(false);
          expect(payload.failedCount).toBe(1);

          expect(payload.failed).toEqual([{ error: "update exploded", trackId: "t1" }]);
          expect(payload.applied).toBe(true);
        },
      );
    },
  );

  testCli(
    "requeue-analysis --apply non-JSON with a failed flip still exits 1 (regression pin)",
    async () => {
      await withStubApi(
        (req, url) => {
          if (req.method === "GET" && url.pathname === "/api/v1/admin/tracks") {
            return Response.json({ totalCount: 1, tracks: [oneFinding] });
          }

          if (req.method === "PATCH" && url.pathname === "/api/v1/admin/tracks/t1") {
            return Response.json(
              { code: "boom", message: "update exploded", ok: false },
              { status: 500 },
            );
          }

          return Response.json(
            { code: "not_found", message: url.pathname, ok: false },
            { status: 404 },
          );
        },
        async (baseUrl) => {
          const result = await runCli(["admin", "tracks", "requeue-analysis", "--apply"], {
            FLUNCLE_API_BASE_URL: baseUrl,
            FLUNCLE_API_TOKEN: "test-token",
          });

          expect(result.exitCode).toBe(1);
          expect(result.stdout).toContain("1 failed:");
          expect(result.stdout).toContain("t1: update exploded");
        },
      );
    },
  );

  testCli(
    "backfills lastfm --json with a failed love reports ok:false, failedCount, exit 1",
    async () => {
      await withStubApi(
        (req, url) => {
          if (req.method === "POST" && url.pathname === "/api/v1/admin/backfill/lastfm") {
            return Response.json({
              dryRun: false,
              failed: [{ error: "vendor 500", logId: "001.1.AA" }],
              failedCount: 1,
              loved: ["002.2.BB"],
              lovedCount: 1,
              nextCursor: null,
              ok: true,
              rateLimited: false,
              skipped: [],
              skippedCount: 0,
            });
          }

          return Response.json(
            { code: "not_found", message: url.pathname, ok: false },
            { status: 404 },
          );
        },
        async (baseUrl) => {
          const result = await runCli(["admin", "backfills", "lastfm", "--json"], {
            FLUNCLE_API_BASE_URL: baseUrl,
            FLUNCLE_API_TOKEN: "test-token",
          });

          expect(result.exitCode).toBe(1);
          const payload = JSON.parse(result.stdout) as Record<string, unknown>;
          expect(payload.ok).toBe(false);
          expect(payload.failedCount).toBe(1);
          expect(payload.failed).toEqual([{ error: "vendor 500", logId: "001.1.AA" }]);

          expect(payload.loved).toEqual(["002.2.BB"]);
          expect(payload.lovedCount).toBe(1);
        },
      );
    },
  );

  testCli("backfills lastfm --json with nothing failed keeps ok:true and exit 0", async () => {
    await withStubApi(
      (req, url) => {
        if (req.method === "POST" && url.pathname === "/api/v1/admin/backfill/lastfm") {
          return Response.json({
            dryRun: false,
            failed: [],
            failedCount: 0,
            loved: ["002.2.BB"],
            lovedCount: 1,
            nextCursor: null,
            ok: true,
            rateLimited: false,
            skipped: [],
            skippedCount: 0,
          });
        }

        return Response.json(
          { code: "not_found", message: url.pathname, ok: false },
          { status: 404 },
        );
      },
      async (baseUrl) => {
        const result = await runCli(["admin", "backfills", "lastfm", "--json"], {
          FLUNCLE_API_BASE_URL: baseUrl,
          FLUNCLE_API_TOKEN: "test-token",
        });

        expect(result.exitCode).toBe(0);
        const payload = JSON.parse(result.stdout) as Record<string, unknown>;
        expect(payload.ok).toBe(true);
        expect(payload.failedCount).toBe(0);
        expect(payload.loved).toEqual(["002.2.BB"]);
      },
    );
  });

  testCli(
    "backfills artist-images --json with a failed fill reports ok:false, failedCount, exit 1",
    async () => {
      await withStubApi(
        (req, url) => {
          if (req.method === "POST" && url.pathname === "/api/v1/admin/backfill/artist-images") {
            return Response.json({
              budgetLimited: false,
              checkedCount: 2,
              dryRun: false,
              failed: [{ artistId: "a1", error: "spotify 500" }],
              failedCount: 1,
              filled: ["a2"],
              filledCount: 1,
              nextCursor: null,
              queueDepth: 1,
              rateLimited: false,
              skipped: [],
              skippedCount: 0,
            });
          }

          return Response.json(
            { code: "not_found", message: url.pathname, ok: false },
            { status: 404 },
          );
        },
        async (baseUrl) => {
          const result = await runCli(["admin", "backfills", "artist-images", "--json"], {
            FLUNCLE_API_BASE_URL: baseUrl,
            FLUNCLE_API_TOKEN: "test-token",
          });

          expect(result.exitCode).toBe(1);
          const payload = JSON.parse(result.stdout) as Record<string, unknown>;
          expect(payload.ok).toBe(false);
          expect(payload.failedCount).toBe(1);
          expect(payload.failed).toEqual([{ artistId: "a1", error: "spotify 500" }]);
          expect(payload.filled).toEqual(["a2"]);
          expect(payload.checkedCount).toBe(2);
          expect(payload.queueDepth).toBe(1);
          expect(payload.rateLimited).toBe(false);
          expect(payload.budgetLimited).toBe(false);
        },
      );
    },
  );

  testCli("cover-masters refuses an unknown --kind before any request", async () => {
    let requests = 0;
    await withStubApi(
      () => {
        requests += 1;
        return Response.json({ ok: false }, { status: 404 });
      },
      async (baseUrl) => {
        const result = await runCli(
          ["admin", "backfills", "cover-masters", "--kind", "artists", "--dry-run", "--json"],
          { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" },
        );

        expect(result.exitCode).not.toBe(0);
        expect(`${result.stdout}${result.stderr}`).toContain(
          "--kind must be one of: album, artist",
        );
        expect(requests).toBe(0);
      },
    );
  });

  testCli("cover-master retry keeps retry=none and the retry cursor on every page", async () => {
    const calls: Array<{ cursor: string | null; retry: string | null }> = [];
    const retryCursor = JSON.stringify([0, "z-public"]);
    await withStubApi(
      (req, url) => {
        if (req.method === "POST" && url.pathname === "/api/v1/admin/backfill/cover-masters") {
          calls.push({
            cursor: url.searchParams.get("cursor"),
            retry: url.searchParams.get("retry"),
          });
          const slugs = calls.length === 1 ? ["z-public"] : ["a-catalogue"];
          return Response.json({
            dryRun: true,
            failed: [],
            failedCount: 0,
            kind: "album",
            nextCursor: calls.length === 1 ? retryCursor : null,
            none: [],
            noneCount: 0,
            ok: true,
            rateLimited: false,
            requeued: slugs,
            requeuedCount: 1,
            resolved: slugs,
            resolvedCount: 1,
          });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
      async (baseUrl) => {
        const result = await runCli(
          ["admin", "backfills", "cover-masters", "--retry-none", "--dry-run", "--json"],
          { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" },
        );
        expect(result.exitCode).toBe(0);
        expect(calls).toEqual([
          { cursor: null, retry: "none" },
          { cursor: retryCursor, retry: "none" },
        ]);
        expect(JSON.parse(result.stdout).requeued).toEqual(["z-public", "a-catalogue"]);
      },
    );
  });

  testCli(
    "backfills artist-images counts checked artists toward --limit and follows skip-only pages",
    async () => {
      const calls: Array<{ cursor: string | null; limit: string | null }> = [];
      const skipped = Array.from({ length: 20 }, (_, index) => `skip-${index}`);
      const filled = Array.from({ length: 20 }, (_, index) => `fill-${index}`);

      await withStubApi(
        (req, url) => {
          if (req.method === "POST" && url.pathname === "/api/v1/admin/backfill/artist-images") {
            calls.push({
              cursor: url.searchParams.get("cursor"),
              limit: url.searchParams.get("limit"),
            });

            if (calls.length === 1) {
              return Response.json({
                budgetLimited: false,
                checkedCount: 20,
                dryRun: false,
                failed: [],
                failedCount: 0,
                filled: [],
                filledCount: 0,
                nextCursor: "a19",
                ok: true,
                queueDepth: 20,
                rateLimited: false,
                skipped,
                skippedCount: 20,
              });
            }

            return Response.json({
              budgetLimited: false,
              checkedCount: 20,
              dryRun: false,
              failed: [],
              failedCount: 0,
              filled,
              filledCount: 20,
              nextCursor: "a39",
              ok: true,
              queueDepth: 12,
              rateLimited: false,
              skipped: [],
              skippedCount: 0,
            });
          }

          return Response.json(
            { code: "not_found", message: url.pathname, ok: false },
            { status: 404 },
          );
        },
        async (baseUrl) => {
          const result = await runCli(
            ["admin", "backfills", "artist-images", "--limit", "40", "--json"],
            {
              FLUNCLE_API_BASE_URL: baseUrl,
              FLUNCLE_API_TOKEN: "test-token",
            },
          );

          expect(result.exitCode).toBe(0);
          expect(calls).toEqual([
            { cursor: null, limit: "40" },
            { cursor: "a19", limit: "20" },
          ]);

          const payload = JSON.parse(result.stdout) as Record<string, unknown>;
          expect(payload.filledCount).toBe(20);
          expect(payload.skippedCount).toBe(20);
          expect(payload.checkedCount).toBe(40);
          expect(payload.queueDepth).toBe(12);
          expect(payload.filled).toEqual(filled);
          expect(payload.skipped).toEqual(skipped);
        },
      );
    },
  );

  testCli(
    "backfills artist-edges runs on its default --limit within the list-limit range",
    async () => {
      const calls: Array<{ dryRun: string | null; limit: string | null }> = [];

      await withStubApi(
        (req, url) => {
          if (req.method === "POST" && url.pathname === "/api/v1/admin/backfill/artist-edges") {
            calls.push({
              dryRun: url.searchParams.get("dryRun"),
              limit: url.searchParams.get("limit"),
            });

            return Response.json({
              dryRun: true,
              edgesWritten: 0,
              fullyMatched: [],
              fullyMatchedCount: 0,
              nextCursor: null,
              ok: true,
              partiallyMatched: [],
              partiallyMatchedCount: 0,
              queueDepth: 0,
              scanned: 0,
              unmatchedNames: 0,
              zeroMatched: [],
              zeroMatchedCount: 0,
            });
          }

          return Response.json(
            { code: "not_found", message: url.pathname, ok: false },
            { status: 404 },
          );
        },
        async (baseUrl) => {
          const result = await runCli(
            ["admin", "backfills", "artist-edges", "--dry-run", "--json"],
            {
              FLUNCLE_API_BASE_URL: baseUrl,
              FLUNCLE_API_TOKEN: "test-token",
            },
          );

          expect(result.exitCode).toBe(0);
          expect(calls).toEqual([{ dryRun: "true", limit: "100" }]);
        },
      );
    },
  );

  testCli("backfills artist-images stops paging on throttle or budget exhaustion", async () => {
    for (const stopField of ["rateLimited", "budgetLimited"] as const) {
      let calls = 0;

      await withStubApi(
        (req, url) => {
          if (req.method === "POST" && url.pathname === "/api/v1/admin/backfill/artist-images") {
            calls += 1;

            return Response.json({
              budgetLimited: stopField === "budgetLimited",
              checkedCount: 1,
              dryRun: false,
              failed: [],
              failedCount: 0,
              filled: [],
              filledCount: 0,
              nextCursor: "still-more",
              ok: true,
              queueDepth: 9,
              rateLimited: stopField === "rateLimited",
              skipped: ["terminal-skip"],
              skippedCount: 1,
            });
          }

          return Response.json(
            { code: "not_found", message: url.pathname, ok: false },
            { status: 404 },
          );
        },
        async (baseUrl) => {
          const result = await runCli(["admin", "backfills", "artist-images", "--json"], {
            FLUNCLE_API_BASE_URL: baseUrl,
            FLUNCLE_API_TOKEN: "test-token",
          });

          expect(result.exitCode).toBe(0);
          expect(calls).toBe(1);

          const payload = JSON.parse(result.stdout) as Record<string, unknown>;
          expect(payload[stopField]).toBe(true);
          expect(payload.skipped).toEqual(["terminal-skip"]);
          expect(payload.queueDepth).toBe(9);
        },
      );
    }
  });
});

function controlCharacterCodes(text: string): number[] {
  const codes: number[] = [];
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if ((code < 0x20 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)) {
      codes.push(code);
    }
  }
  return codes;
}

describe("admin submissions output", () => {
  testCli("listing and reviewing never print control characters from submission text", async () => {
    const submission = {
      artists: ["Artist\u001b[2J"],
      contact: "contact\u001b]0;title\u0007",
      createdAt: "2026-11-15T00:00:00.000Z",
      id: "sub_1",
      note: "first line\u009b31m\nsecond line",
      source: "web",
      spotifyTrackId: "track",
      spotifyUrl: "https://open.spotify.com/track/track",
      status: "pending",
      title: "Title\r\u001b[1A",
    };

    await withStubApi(
      (_req, url) =>
        url.pathname === "/api/v1/admin/submissions"
          ? Response.json({ submissions: [submission] })
          : Response.json({ submission }),
      async (baseUrl) => {
        const env = { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" };
        const list = await runCli(["admin", "submissions"], env);
        const review = await runCli(["admin", "submissions", "review", "sub_1"], env);

        for (const result of [list, review]) {
          expect(result.exitCode).toBe(0);
          expect(controlCharacterCodes(result.stdout)).toEqual([]);
          expect(result.stdout).toContain("Artist[2J — Title[1A");
          expect(result.stdout).toContain("Note: first line31m\nsecond line");
        }
      },
    );
  });
});

async function withStubApi(
  handler: (req: Request, url: URL) => Promise<Response> | Response,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = Bun.serve({
    fetch: async (req) => handler(req, new URL(req.url)),
    hostname: "127.0.0.1",
    port: 0,
  });

  try {
    await fn(`http://127.0.0.1:${server.port}`);
  } finally {
    await server.stop(true);
  }
}

async function runCli(
  args: string[],
  env?: Record<string, string>,
): Promise<{
  exitCode: number;
  stderr: string;
  stdout: string;
}> {
  const inherited: Record<string, string | undefined> = { ...process.env };
  delete inherited.FLUNCLE_API_TOKEN;
  const proc = Bun.spawn([process.execPath, cliPath, ...args], {
    env: {
      ...inherited,
      FLUNCLE_API_BASE_URL: "http://127.0.0.1:1",
      NODE_ENV: "test",
      ...env,
    },
    killSignal: "SIGKILL",
    stderr: "pipe",
    stdout: "pipe",
    timeout: CLI_PROCESS_TIMEOUT_MS,
  });

  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    return {
      exitCode,
      stderr,
      stdout,
    };
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
    }
    await proc.exited;
  }
}

type PipeReader = "after-exit" | "immediately";

function runCliIntoKernelPipe(
  args: string[],
  baseUrl: string,
  reader: PipeReader,
): Promise<{ exitCode: number; received: string }> {
  return runIntoKernelPipe(
    [process.execPath, cliPath, ...args],
    { FLUNCLE_API_BASE_URL: baseUrl, FLUNCLE_API_TOKEN: "test-token" },
    reader,
  );
}

async function runIntoKernelPipe(
  command: string[],
  env: Record<string, string>,
  reader: PipeReader,
): Promise<{ exitCode: number; received: string }> {
  const dir = mkdtempSync(join(tmpdir(), "fluncle-cli-pipe-"));
  const statusFile = join(dir, "status");
  const receivedFile = join(dir, "received");
  const script =
    'status="$1" received="$2" reader="$3"; shift 3; { "$@"; echo "$?" > "$status.partial"; mv "$status.partial" "$status"; } | { if [ "$reader" = after-exit ]; then until [ -e "$status" ]; do sleep 0.05; done; fi; cat > "$received"; }';

  try {
    const proc = Bun.spawn(
      ["sh", "-c", script, "sh", statusFile, receivedFile, reader, ...command],
      {
        env: {
          ...process.env,
          NODE_ENV: "test",
          ...env,
        },
        killSignal: "SIGKILL",
        stderr: "ignore",
        stdout: "ignore",
        timeout: CLI_PROCESS_TIMEOUT_MS,
      },
    );
    await proc.exited;

    return {
      exitCode: Number(readFileSync(statusFile, "utf8").trim()),
      received: readFileSync(receivedFile, "utf8"),
    };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

async function readSourceFiles(): Promise<Array<[string, string]>> {
  const srcDir = new URL("./", import.meta.url).pathname;
  const glob = new Bun.Glob("**/*.ts");
  const files: Array<[string, string]> = [];

  for await (const relativePath of glob.scan({ cwd: srcDir })) {
    if (relativePath.endsWith(".test.ts")) {
      continue;
    }
    files.push([relativePath, await Bun.file(`${srcDir}${relativePath}`).text()]);
  }

  return files.sort(([a], [b]) => a.localeCompare(b));
}

describe("the stringOptions invariant", () => {
  test("every declared value-taking option is in stringOptions", async () => {
    const source = await Bun.file(cliPath).text();

    const declared = new Set<string>();
    for (const [, fileSource] of await readSourceFiles()) {
      for (const match of fileSource.matchAll(
        /\.(?:option|requiredOption)\(\s*\n?\s*"(--[a-z][a-z-]*) [<[]/g,
      )) {
        const flag = match[1];
        if (flag !== undefined && flag !== "--env") {
          declared.add(flag);
        }
      }
    }

    const setSource = source.match(/const stringOptions = new Set\(\[(.*?)\]\)/s);
    expect(setSource?.[1]).toBeDefined();
    const allowed = new Set(
      [...(setSource?.[1] ?? "").matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]),
    );

    expect(declared.size).toBeGreaterThan(30);

    const missing = [...declared].filter((flag) => !allowed.has(flag)).sort();
    expect(missing).toEqual([]);
  });

  test("no boolean flag shares its name with a stringOptions entry", async () => {
    const source = await Bun.file(cliPath).text();
    const setSource = source.match(/const stringOptions = new Set\(\[(.*?)\]\)/s);
    const allowed = new Set(
      [...(setSource?.[1] ?? "").matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]),
    );

    const booleans = new Set<string>();
    for (const [, fileSource] of await readSourceFiles()) {
      for (const match of fileSource.matchAll(
        /\.(?:option|requiredOption)\(\s*\n?\s*"(--[a-z][a-z-]*)"\s*,/g,
      )) {
        const flag = match[1];
        if (flag !== undefined) {
          booleans.add(flag);
        }
      }
    }

    expect(booleans.size).toBeGreaterThan(10);
    expect([...booleans].filter((flag) => allowed.has(flag)).sort()).toEqual([]);
  });

  testCli(
    "a value option's value never leaks into the positionals (the triage shape)",
    async () => {
      const result = await runCli([
        "admin",
        "submissions",
        "triage",
        "some-id",
        "--verdict-file",
        "/nonexistent-verdict.txt",
        "--json",
      ]);

      expect(result.stdout).not.toContain("Unknown submissions arguments");
      expect(result.stderr).not.toContain("Unknown submissions arguments");

      expect(result.stdout).not.toContain("Unknown submissions command");
      expect(result.stderr).not.toContain("Unknown submissions command");
    },
  );
});
