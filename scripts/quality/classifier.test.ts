import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { classifyPaths, cloudflareExcludePatterns, triggersWorkerBuild } from "./classifier.mjs";
import { commandsForLane } from "./run-lane.mjs";

describe("dependency-closure classifier", () => {
  test("an empty change set fails closed unless the caller proves a comparison base", () => {
    expect(classifyPaths([]).full).toBe(true);

    const local = classifyPaths([], { emptyChangeSet: "pass" });
    expect(local.full).toBe(false);
    expect(local.packages).toEqual([]);
    expect(local.lanes.e2e).toBe(false);
    expect(local.lanes.static).toBe(false);
    expect(
      [
        "static",
        "packages",
        "scripts",
        "python",
        "go-ssh",
        "go-dns",
        "sonar",
        "workflows",
        "e2e",
      ].flatMap((lane) => commandsForLane(local, lane)),
    ).toEqual([]);
  });

  test("a CLI-only change excludes web E2E and includes the CLI", () => {
    const plan = classifyPaths(["apps/cli/src/commands/recent.ts"]);

    expect(plan.lanes.e2e).toBe(false);
    expect(plan.packages).toContain("@fluncle/cli");
    expect(plan.packages).not.toContain("@fluncle/web");
    expect(plan.release.cli).toBe(true);
  });

  test("shared contracts select every dependent including public web", () => {
    const plan = classifyPaths(["packages/contracts/src/orpc/tracks.ts"]);

    expect(plan.packages).toEqual(
      expect.arrayContaining([
        "@fluncle/cli",
        "@fluncle/extension",
        "@fluncle/mobile",
        "@fluncle/video",
        "@fluncle/web",
        "fluncle-raycast",
      ]),
    );
    expect(plan.lanes.e2e).toBe(true);
  });

  test("web migrations preserve migration and deterministic browser contracts", () => {
    const plan = classifyPaths(["apps/web/drizzle/0099_example.sql"]);

    expect(plan.lanes.migrations).toBe(true);
    expect(plan.lanes.e2e).toBe(true);
    expect(plan.packages).toContain("@fluncle/web");
  });

  test("Go, Rust, extension, mobile, Raycast, and media stay isolated", () => {
    const cases = [
      ["apps/ssh/main.go", "goSsh"],
      ["apps/dns/main.go", "goDns"],
      ["apps/sonar/src/main.rs", "sonar"],
    ] as const;

    for (const [path, lane] of cases) {
      const plan = classifyPaths([path]);
      expect(plan.lanes[lane], path).toBe(true);
      expect(plan.lanes.e2e, path).toBe(false);
    }

    for (const [path, packageName] of [
      ["apps/extension/src/background.ts", "@fluncle/extension"],
      ["apps/mobile/app/index.tsx", "@fluncle/mobile"],
      ["apps/raycast/src/recent.tsx", "fluncle-raycast"],
      ["packages/media/src/index.ts", "@fluncle/media"],
    ]) {
      const plan = classifyPaths([path]);
      expect(plan.packages, path).toContain(packageName);
      expect(plan.lanes.e2e, path).toBe(false);
    }
  });

  test("standalone scripts select their dedicated checks", () => {
    for (const path of [
      "docs/agents/hermes/scripts/crawl-sweep.ts",
      "docs/agents/hermes/scripts/audit/rotation.test.ts",
      "docs/agents/hermes/scripts/tsconfig.json",
      "scripts/ux-capture.ts",
      ".claude/hooks/guard-protected-files.test.ts",
      "packages/skills/fluncle-track-enrichment/scripts/analyze-track.ts",
      ".agents/skills/fluncle-track-enrichment/scripts/analyze-track.ts",
      "packages/skills/tsconfig.json",
    ]) {
      const plan = classifyPaths([path]);
      expect(plan.lanes.scripts, path).toBe(true);
      expect(plan.packages, path).toContain("@fluncle/tooling");
      expect(plan.lanes.e2e, path).toBe(false);
      expect(plan.full, path).toBe(false);
    }
    expect(classifyPaths(["docs/agents/hermes-agent.md"]).packages).not.toContain(
      "@fluncle/tooling",
    );
  });

  test("tooling follows its web imports", () => {
    expect(classifyPaths(["apps/web/scripts/post-deploy-probe.ts"]).packages).toContain(
      "@fluncle/tooling",
    );
  });

  test("Python sources and label-triage scripts select the Python lane without full validation", () => {
    for (const path of [
      "packages/skills/fluncle-label-triage/scripts/merge-round.py",
      "packages/skills/fluncle-label-triage/scripts/tests/test_merge_verify.py",
      "packages/skills/fluncle-label-triage/scripts/triage-workflow.js",
      ".agents/skills/fluncle-label-triage/scripts/merge-round.py",
      "packages/skills/fluncle-mixtapes/scripts/rekordbox-derive-cues.py",
      "packages/skills/fluncle-rekordbox-sync/scripts/test_sync_rules.py",
      "packages/skills/fluncle-hetzner-ops/scripts/tests/test_reboot_status.py",
      "packages/live/scripts/m2-sender/sender.py",
      "packages/live/scripts/m2-sender/test_livedeck.py",
      "scripts/discovery/style_gate.py",
      "scripts/discovery/test_style_spike.py",
      ".agents/skills/fluncle-rekordbox-sync/scripts/rekordbox_sync.py",
    ]) {
      const plan = classifyPaths([path]);
      expect(plan.full, path).toBe(false);
      expect(plan.unknownFiles, path).toEqual([]);
      expect(plan.lanes.e2e, path).toBe(false);
      expect(commandsForLane(plan, "python"), path).toEqual([
        { args: ["run", "test:python"], options: {}, program: "bun" },
      ]);
    }
  });

  test("unrelated owned paths exclude Python", () => {
    for (const path of [
      "docs/label-entity.md",
      "apps/cli/src/cli.ts",
      "apps/web/src/routes/index.tsx",
      "scripts/ux-capture.ts",
      ".agents/skills/other/scripts/helper.ts",
    ]) {
      expect(commandsForLane(classifyPaths([path]), "python"), path).toEqual([]);
    }
  });

  test("scheduled and explicit full backstops include Python", () => {
    expect(classifyPaths(["docs/label-entity.md"], { forceFull: true }).lanes.python).toBe(true);
    expect(classifyPaths([]).lanes.python).toBe(true);
  });

  test("every TypeScript addition selects the inventory audit even in documentation", () => {
    for (const path of [
      "docs/example.ts",
      ".agents/skills/fluncle-example/helper.ts",
      "apps/cli/src/example.mts",
      "apps/mobile/example.cts",
      "docs/example.tsx",
    ]) {
      expect(classifyPaths([path]).packages, path).toContain("@fluncle/tooling");
    }
    for (const path of ["docs/example.md", ".agents/skills/fluncle-example/SKILL.md"]) {
      expect(classifyPaths([path]).packages, path).not.toContain("@fluncle/tooling");
    }
  });

  test("Hermes modules consumed by web select their consumer checks", () => {
    for (const name of [
      "cron-freshness",
      "cron-marker",
      "daily-retry-state",
      "database-admission-phase",
      "fluncle-healthcheck",
      "pipeline-watch-evaluate",
    ]) {
      const plan = classifyPaths([`docs/agents/hermes/scripts/${name}.ts`]);
      expect(plan.full, name).toBe(false);
      expect(plan.lanes.scripts, name).toBe(true);
      expect(plan.lanes.e2e, name).toBe(true);
      expect(plan.packages, name).toContain("@fluncle/web");
    }
  });

  test("host automation selects its script and web contracts without E2E", () => {
    for (const path of [
      "docs/agents/hermes/capture-timer/fluncle-capture.timer",
      "docs/agents/hermes/scripts/capture-sweep.ts",
      "apps/ssh/deploy/fluncle-ssh-freshen.sh",
      "apps/ssh/watchdog/fluncle-rave-watchdog.sh",
      "apps/sonar/deploy/fluncle-sonar-freshen.timer",
    ]) {
      const plan = classifyPaths([path]);
      expect(plan.full, path).toBe(false);
      expect(plan.lanes.scripts, path).toBe(true);
      expect(plan.lanes.e2e, path).toBe(false);
      expect(plan.packages, path).toContain("@fluncle/web");
    }

    const prose = classifyPaths(["docs/agents/hermes/cron/README.md"]);
    expect(prose.lanes.scripts).toBe(false);
    expect(prose.packages).toEqual([]);
  });

  test("sources the box scripts consume select the scripts lane", () => {
    for (const path of [
      "apps/web/src/lib/server/track-match.ts",
      "apps/cli/src/cli.ts",
      "packages/contracts/src/orpc/tracks.ts",
      "packages/registry/src/index.ts",
      "packages/media/src/index.ts",
    ]) {
      expect(classifyPaths([path]).lanes.scripts, path).toBe(true);
    }
    for (const path of ["apps/mobile/app/index.tsx", "apps/ssh/main.go", "docs/search.md"]) {
      expect(classifyPaths([path]).lanes.scripts, path).toBe(false);
    }
  });

  test("documents with parity tests select the package that owns the test", () => {
    for (const [path, packageName] of [
      ["docs/naming-conventions.md", "@fluncle/cli"],
      ["docs/surfaces-doctrine.md", "@fluncle/registry"],
    ]) {
      const plan = classifyPaths([path]);
      expect(plan.packages, path).toEqual([packageName]);
      expect(plan.lanes.e2e, path).toBe(false);
    }
  });

  test("discovery capture selects scripts without public-web E2E", () => {
    const plan = classifyPaths([
      "scripts/ux-capture.ts",
      "scripts/ux-capture/report.ts",
      "scripts/ux-capture/report.test.ts",
    ]);

    expect(plan.full).toBe(false);
    expect(plan.unknownFiles).toEqual([]);
    expect(plan.lanes.scripts).toBe(true);
    expect(plan.lanes.e2e).toBe(false);
  });

  test("workflow, lockfile, root config, harness, and unknown paths fail closed", () => {
    for (const path of [
      ".github/workflows/quality-checks.yml",
      ".claude/settings.json",
      ".codex/hooks.json",
      ".husky/pre-commit",
      "bun.lock",
      "scripts/quality/classifier.mjs",
      "turbo.json",
      "new-top-level-surface/file.ts",
    ]) {
      const plan = classifyPaths([path]);
      expect(plan.full, path).toBe(true);
      expect(plan.lanes.e2e, path).toBe(true);
      expect(plan.lanes.goDns, path).toBe(true);
      expect(plan.lanes.sonar, path).toBe(true);
      expect(plan.lanes.python, path).toBe(true);
    }

    expect(
      classifyPaths(["apps/sonar/src/main.rs", "apps/new-unowned/surface.ts"]).unknownFiles,
    ).toEqual(["apps/new-unowned/surface.ts"]);
  });

  test("worktree setup files run only the static lane", () => {
    const plan = classifyPaths([".config/wt.toml", ".worktreeinclude"]);

    expect(plan.full).toBe(false);
    expect(plan.unknownFiles).toEqual([]);
    expect(plan.packages).toEqual([]);
    expect(plan.lanes).toEqual({
      docs: false,
      e2e: false,
      goDns: false,
      goSsh: false,
      migrations: false,
      python: false,
      scripts: false,
      sonar: false,
      static: true,
      workflows: false,
    });
  });

  test("documentation does not run public-web E2E", () => {
    const plan = classifyPaths(["docs/search.md"]);
    expect(plan.lanes.docs).toBe(true);
    expect(plan.lanes.e2e).toBe(false);
    expect(plan.packages).toEqual([]);
  });
});

describe("Cloudflare deploy watch paths", () => {
  test("the committed Cloudflare pattern list is deterministic", () => {
    expect(cloudflareExcludePatterns()).toContain("docs/*");
    expect(cloudflareExcludePatterns()).toContain(".github/*");
    expect(cloudflareExcludePatterns()).toContain("AGENTS.md");
    expect(new Set(cloudflareExcludePatterns()).size).toBe(cloudflareExcludePatterns().length);
  });

  test("excluded-only changes skip deploy while product and unknown paths deploy", () => {
    expect(triggersWorkerBuild("docs/search.md")).toBe(false);
    expect(triggersWorkerBuild("apps/cli/src/cli.ts")).toBe(false);
    expect(triggersWorkerBuild("apps/web/src/routes/index.tsx")).toBe(true);
    expect(triggersWorkerBuild("packages/contracts/src/orpc/tracks.ts")).toBe(true);
    expect(triggersWorkerBuild("packages/new-shared/src/index.ts")).toBe(true);
  });

  test("an agent-skill-only change is an expected deploy skip, never a waited-for build", () => {
    const skillsOnly = [
      ".agents/skills/fluncle-rfc-writer/SKILL.md",
      ".claude/skills/fluncle-rfc-writer",
      "packages/skills/fluncle-rfc-writer/SKILL.md",
      "packages/skills/fluncle-rfc-writer/references/rfc-template.md",
      "skills-lock.json",
    ];

    for (const path of skillsOnly) {
      expect(triggersWorkerBuild(path)).toBe(false);
    }
    expect(classifyPaths(skillsOnly).deploy).toBe(false);
    expect(classifyPaths(skillsOnly).full).toBe(true);
    expect(cloudflareExcludePatterns()).toEqual(
      expect.arrayContaining(["packages/skills/*", "skills-lock.json"]),
    );
  });

  test("agent-skill sources stay outside every workspace the Worker can build", () => {
    const repositoryRoot = join(import.meta.dir, "..", "..");

    expect(existsSync(join(repositoryRoot, "packages/skills/package.json"))).toBe(false);
    expect(existsSync(join(repositoryRoot, ".agents/package.json"))).toBe(false);
  });

  test("Cloudflare bypasses watch paths for empty, 3000-file, and 20-commit pushes", () => {
    expect(classifyPaths([]).deploy).toBe(true);
    expect(
      classifyPaths(Array.from({ length: 3_000 }, (_, index) => `docs/${index}.md`)).deploy,
    ).toBe(true);
    expect(classifyPaths(["docs/only.md"], { commitCount: 20 }).deploy).toBe(true);
    expect(classifyPaths(["docs/only.md"], { commitCount: 19 }).deploy).toBe(false);
  });
});
