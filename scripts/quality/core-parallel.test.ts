import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";

type Step = { if?: string; name: string; run?: string };
const quality = parse(
  readFileSync(join(import.meta.dir, "../../.github/workflows/quality-checks.yml"), "utf8"),
);

function enabled(step: Step, leg: string, scriptsSelected = true) {
  const outputs = Object.fromEntries(
    ["turbo", "scripts", "python", "go_ssh", "go_dns", "sonar", "migrations", "workflows"].map(
      (key) => [key, "true"],
    ),
  );
  outputs.scripts = String(scriptsSelected);
  return (
    !step.if ||
    runInNewContext(step.if.replace(/\.([\w]+-[\w-]+)/g, '["$1"]'), {
      always: () => true,
      github: { event_name: "push", ref: "refs/heads/main" },
      matrix: { leg },
      steps: {
        cargo_cache: { outputs: { "cache-hit": "false" } },
        classify: { outputs },
        turbo_cache: { outputs: { "cache-hit": "false" } },
      },
      success: () => true,
    })
  );
}

function laneExecutions(leg: string) {
  const steps: Step[] = quality.jobs.core_lanes?.steps ?? [];
  return steps
    .filter((step) => step.run?.includes("--lane ") && enabled(step, leg))
    .map((step) => /--lane ([\w-]+)/.exec(step.run ?? "")?.[1])
    .sort((a, b) => (a ?? "").localeCompare(b ?? ""));
}

describe("parallel core evidence", () => {
  test("the scripts leg provisions ffmpeg before running standalone tests", () => {
    const steps: Step[] = quality.jobs.core_lanes.steps;
    const installIndex = steps.findIndex(
      (step) => step.name === "Install ffmpeg for the script test fixtures",
    );
    const scriptsIndex = steps.findIndex((step) => step.name === "Run standalone script tests");
    const install = steps[installIndex];
    assert(install, "The scripts leg needs an ffmpeg setup step");
    expect(installIndex).toBeLessThan(scriptsIndex);
    expect(install.run).toContain("apt-get install -y --no-install-recommends ffmpeg");
    expect(enabled(install, "scripts")).toBe(true);
    expect(enabled(install, "scripts", false)).toBe(false);
    expect(enabled(install, "packages")).toBe(false);
    expect(enabled(install, "native")).toBe(false);
  });

  test("the full classifier plan runs every core lane exactly once across hosted legs", () => {
    expect(quality.jobs.core_lanes?.strategy).toEqual({
      "fail-fast": false,
      matrix: { leg: ["packages", "scripts", "native"] },
    });
    expect(quality.jobs.core_lanes?.["runs-on"]).toBe("ubuntu-latest");
    expect(laneExecutions("packages")).toEqual(["packages", "static", "workflows"]);
    expect(laneExecutions("scripts")).toEqual(["python", "scripts"]);
    expect(laneExecutions("native")).toEqual(["go-dns", "go-ssh", "sonar"]);
  });

  test.each([
    ["Migrations are append-only", "packages"],
    ["Restore bounded Turbo snapshot", "packages"],
    ["Save bounded Turbo snapshot from main", "packages"],
    ["Restore bounded Cargo snapshot", "native"],
    ["Save bounded Cargo snapshot from main", "native"],
  ])("%s has one owner on a full main validation", (name, owner) => {
    const step: Step | undefined = quality.jobs.core_lanes?.steps.find(
      (step: Step) => step.name === name,
    );
    expect(step).toBeDefined();
    expect(["packages", "scripts", "native"].filter((leg) => step && enabled(step, leg))).toEqual([
      owner,
    ]);
  });

  test.each(["success", "failure", "cancelled", "skipped", ""])(
    "the protected core result enforces matrix result %s",
    (state) => {
      expect(quality.jobs.core?.needs).toEqual(["pr_state", "core_lanes"]);
      expect(quality.jobs.gate?.needs).toBe("pr_state");
      const step: Step | undefined = quality.jobs.core?.steps.find(
        (step: Step) => step.name === "Conclude selected core lanes",
      );
      expect(step?.run).toBeString();
      const result = spawnSync("bash", ["-c", step?.run ?? "exit 9"], {
        encoding: "utf8",
        env: { ...process.env, CORE_RESULT: state },
      });
      expect(result.status, result.stderr).toBe(state === "success" ? 0 : 1);
    },
  );
});
