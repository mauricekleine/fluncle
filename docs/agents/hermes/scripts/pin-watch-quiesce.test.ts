import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PIN_WATCH = join(import.meta.dir, "..", "pin-watch", "rebuild-hermes.sh");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function extractFunction(source: string, functionName: string): string {
  const start = source.indexOf(`${functionName}() {`);
  if (start < 0) {
    throw new Error(`missing ${functionName}`);
  }

  let depth = 0;
  let opened = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (character === "{") {
      depth += 1;
      opened = true;
    } else if (character === "}") {
      depth -= 1;
      if (opened && depth === 0) {
        return source.slice(start, index + 1);
      }
    }
  }

  throw new Error(`unterminated ${functionName}`);
}

type Run = {
  calls: string[];
  status: number | null;
  stderr: string;
  stopped: string;
};

function runQuiesce(options: {
  active: readonly string[];
  drainTimeout?: number;
  lockSource?: string;
  runningPolls?: Readonly<Record<string, number>>;
}): Run {
  const root = mkdtempSync(join(tmpdir(), "fluncle-pin-watch-quiesce-"));
  roots.push(root);
  const calls = join(root, "calls");
  const state = join(root, "active");
  writeFileSync(calls, "");
  writeFileSync(state, options.active.map((timer) => `${timer}\n`).join(""));
  for (const [service, polls] of Object.entries(options.runningPolls ?? {})) {
    writeFileSync(join(root, `${service}.polls`), `${polls}\n`);
  }
  const source = readFileSync(PIN_WATCH, "utf8");
  const runner = join(root, "runner.sh");

  writeFileSync(
    runner,
    `#!/usr/bin/env bash
set -euo pipefail
CONTAINER=hermes
REBAKE_LOCK=""
SWEEP_DRAIN_TIMEOUT=${options.drainTimeout ?? 0}
STOPPED_TIMERS=()
log() { printf '[pin-watch] %s\\n' "$*" >&2; }
die() { printf 'FATAL:%s\\n' "$*" >&2; exit 1; }
run_event_now() { printf 'now\\n'; }
docker() { printf '%s' "${options.lockSource ?? ""}"; }
setpriv() {
  printf 'setpriv %s\\n' "$*" >>"${calls}"
  while [ "\${1#--}" != "$1" ]; do shift; done
  "$@"
}
sleep() { printf 'sleep %s\\n' "$*" >>"${calls}"; }
systemctl() {
  local polls
  printf '%s\\n' "$*" >>"${calls}"
  case "$1" in
    list-units) cat "${state}" ;;
    is-active) return 3 ;;
    show)
      polls="$(cat "${root}/$2.polls" 2>/dev/null || printf 0)"
      if [ "$polls" -gt 0 ]; then
        printf '%s\\n' "$((polls - 1))" >"${root}/$2.polls"
        printf 'activating\\n'
      else
        printf 'inactive\\n'
      fi
      ;;
  esac
  return 0
}
${extractFunction(source, "service_is_running")}
${extractFunction(source, "quiesce_sweeps")}
quiesce_sweeps
printf '%s\\n' "\${STOPPED_TIMERS[*]:-}" >"${root}/stopped"
`,
  );

  const result = spawnSync("bash", [runner], { encoding: "utf8" });

  return {
    calls: readFileSync(calls, "utf8").split("\n").filter(Boolean),
    status: result.status,
    stderr: result.stderr,
    stopped: existsSync(join(root, "stopped"))
      ? readFileSync(join(root, "stopped"), "utf8").trim()
      : "",
  };
}

describe("pin-watch quiesces every active sweep timer", () => {
  test("stops each active sweep timer and records it for the restore, sparing the healthcheck and pin-watch", () => {
    const run = runQuiesce({
      active: [
        "fluncle-alpha.timer",
        "fluncle-healthcheck.timer",
        "fluncle-beta.timer",
        "fluncle-pin-watch.timer",
      ],
    });

    expect(run.status, run.stderr).toBe(0);
    expect(run.calls).toContain("stop fluncle-alpha.timer");
    expect(run.calls).toContain("stop fluncle-beta.timer");
    expect(run.calls).not.toContain("stop fluncle-healthcheck.timer");
    expect(run.calls).not.toContain("stop fluncle-pin-watch.timer");
    expect(run.stopped).toBe("fluncle-alpha.timer fluncle-beta.timer");
  });

  test("no active sweep timer leaves nothing to stop or restore", () => {
    const run = runQuiesce({ active: ["fluncle-healthcheck.timer"] });

    expect(run.status, run.stderr).toBe(0);
    expect(run.calls.some((call) => call.startsWith("stop "))).toBe(false);
    expect(run.stopped).toBe("");
  });
});

describe("pin-watch drains sweeps that are already running", () => {
  const sleeps = (run: Run) => run.calls.filter((call) => call.startsWith("sleep ")).length;

  test("a oneshot sweep that is still activating holds the rebuild until it finishes", () => {
    const run = runQuiesce({
      active: ["fluncle-alpha.timer", "fluncle-beta.timer"],
      drainTimeout: 60,
      runningPolls: { "fluncle-alpha.service": 2, "fluncle-beta.service": 3 },
    });

    expect(run.status, run.stderr).toBe(0);
    expect(sleeps(run)).toBe(5);
    expect(run.stderr).not.toContain("drain timeout");
  });

  test("every running sweep shares one drain deadline", () => {
    const run = runQuiesce({
      active: ["fluncle-alpha.timer", "fluncle-beta.timer"],
      drainTimeout: 9,
      runningPolls: { "fluncle-alpha.service": 99, "fluncle-beta.service": 99 },
    });

    expect(run.status, run.stderr).toBe(0);
    expect(sleeps(run)).toBe(3);
    expect(run.stderr).toContain("drain timeout (9s): fluncle-alpha.service still active");
    expect(run.stderr).toContain("drain timeout (9s): fluncle-beta.service still active");
  });
});

describe("pin-watch writes the rebake lock only as a fresh file", () => {
  function lockDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), "fluncle-pin-watch-lock-"));
    roots.push(directory);
    return directory;
  }

  test("a link left at the lock path is replaced, and its existing target is untouched", () => {
    const data = lockDirectory();
    const target = join(data, "victim");
    writeFileSync(target, "original\n");
    symlinkSync(target, join(data, "rebake.lock"));

    const run = runQuiesce({ active: ["fluncle-live.timer"], lockSource: data });

    expect(run.status).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("original\n");
    expect(lstatSync(join(data, "rebake.lock")).isFile()).toBe(true);
    expect(
      run.calls.some((call) =>
        call.startsWith("setpriv --reuid=10000 --regid=10000 --clear-groups "),
      ),
    ).toBe(true);
  });

  test("a dangling link left at the lock path never creates its target", () => {
    const data = lockDirectory();
    const target = join(data, "missing");
    symlinkSync(target, join(data, "rebake.lock"));

    const run = runQuiesce({ active: ["fluncle-live.timer"], lockSource: data });

    expect(run.status).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(lstatSync(join(data, "rebake.lock")).isFile()).toBe(true);
  });
});
