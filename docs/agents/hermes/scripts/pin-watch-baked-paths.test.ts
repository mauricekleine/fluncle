import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const DOCKERFILE = "docs/agents/hermes/Dockerfile";
const PIN_WATCH = join(import.meta.dir, "..", "pin-watch", "rebuild-hermes.sh");

function deriveBakedPathsFunction(): string {
  const source = readFileSync(PIN_WATCH, "utf8");
  const start = source.indexOf("derive_baked_paths() {");
  const end = source.indexOf("\n}\n", start);

  if (start < 0 || end < 0) {
    throw new Error("rebuild-hermes.sh has no derive_baked_paths function");
  }

  return source.slice(start, end + 2);
}

function derive(repoDir: string, dockerfile: string): string[] {
  const run = spawnSync(
    "bash",
    ["-c", `set -euo pipefail\n${deriveBakedPathsFunction()}\nderive_baked_paths`],
    { encoding: "utf8", env: { ...process.env, DOCKERFILE: dockerfile, REPO_DIR: repoDir } },
  );

  if (run.status !== 0) {
    throw new Error(`derive_baked_paths failed: ${run.stderr}`);
  }

  return run.stdout.split("\n").filter(Boolean);
}

function dockerCopySources(dockerfile: string): string[] {
  const statements: string[] = [];
  let pending = "";

  for (const line of dockerfile.split("\n")) {
    if (/^\s*#/.test(line)) {
      continue;
    }

    const continued = /\\\s*$/.test(line);
    pending += `${line.replace(/\\\s*$/, "")} `;

    if (!continued) {
      statements.push(pending.trim());
      pending = "";
    }
  }

  const sources = new Set<string>();

  for (const statement of statements) {
    const [instruction, ...args] = statement.split(/\s+/);

    if (instruction?.toUpperCase() !== "COPY" || statement.includes("--from=")) {
      continue;
    }

    const paths = args.filter((arg) => !arg.startsWith("--"));

    for (const source of paths.slice(0, -1)) {
      sources.add(source.replace(/\/+$/, ""));
    }
  }

  return [...sources].sort();
}

function runWatch(root: string, mode: string, overrides: Record<string, string> = {}) {
  const runner = `
git() { printf 'git %s\\n' "$*" >>"$TRACE"; }
flock() { :; }
if [ "$FAIL_SCRATCH" = 1 ]; then mktemp() { return 1; }; fi
systemctl() { printf 'systemctl %s\\n' "$*" >>"$TRACE"; return 1; }
curl() { printf 'curl\\n' >>"$TRACE"; return 1; }
docker() {
  printf 'docker %s\\n' "$*" >>"$TRACE"
  case "$*" in
    "build "* | "inspect "*) ;;
    "exec hermes fluncle version") echo "$FLUNCLE" ;;
    "exec hermes claude --version") echo "$CLAUDE" ;;
    "exec hermes cat /opt/.hermes-baked-fp") echo "$STAMP" ;;
    *) return 1 ;;
  esac
}
source "$SCRIPT" "$MODE"
`;
  const trace = join(root, "trace");
  writeFileSync(trace, "");
  const result = spawnSync("bash", ["-c", runner], {
    cwd: root,
    encoding: "utf8",
    env: {
      CLAUDE: "2.3.4",
      FLUNCLE: "1.2.3",
      GIT_INDEX_FILE: join(root, "caller-index"),
      MODE: mode,
      PATH: process.env.PATH,
      PINWATCH_LAST_BUILD_FILE: join(root, "last-build"),
      PINWATCH_LOCK: join(root, "lock"),
      PINWATCH_REPO_DIR: mode === "--build-restore" ? join(root, "unrelated") : root,
      SCRIPT: PIN_WATCH,
      STAMP: "",
      TMPDIR: root,
      TRACE: trace,
      ...overrides,
    },
  });
  return { ...result, calls: readFileSync(trace, "utf8") };
}

describe("pin-watch's baked-path fingerprint", () => {
  test("a prepared archive and matching first tick share the stamp without a swap", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pin-watch-restore-")));
    try {
      mkdirSync(join(root, "docs/agents/hermes/scripts"), { recursive: true });
      const script = join(root, "docs/agents/hermes/scripts/sweep.sh");
      writeFileSync(script, "echo ok");
      writeFileSync(
        join(root, DOCKERFILE),
        [
          "FROM scratch",
          "RUN echo releases/download/v1.2.3/fluncle-linux",
          "RUN echo @anthropic-ai/claude-code@2.3.4",
          "COPY docs/agents/hermes/scripts /scripts",
        ].join("\n"),
      );
      const build = runWatch(root, "--build-restore");
      expect(build.status, build.stderr).toBe(0);
      const stamp = /^fingerprint: ([a-f0-9]{64})$/m.exec(build.stdout)?.[1] ?? "";
      expect(stamp).toHaveLength(64);
      expect(build.calls.trim()).toBe(
        `docker build --build-arg FLUNCLE_BAKED_FP=${stamp} -f ${root}/${DOCKERFILE} -t fluncle-hermes:restore ${root}`,
      );
      expect(existsSync(join(root, "lock"))).toBe(false);
      expect(existsSync(join(root, "caller-index"))).toBe(false);
      mkdirSync(join(root, ".git"));
      writeFileSync(join(root, "unrelated.md"), "outside the build");
      const current = runWatch(root, "--if-stale", { STAMP: stamp });
      expect(current.status, current.stderr).toBe(0);
      expect(current.stderr).toContain("pins + baked content current");
      expect(current.calls).not.toMatch(/systemctl|docker (build|stop|run|rm)/);
      expect(existsSync(join(root, "last-build"))).toBe(false);

      writeFileSync(join(root, "last-build"), String(Math.floor(Date.now() / 1000)));
      const expectDrift = (overrides: Record<string, string> = {}) => {
        const tick = runWatch(root, "--if-stale", { STAMP: stamp, ...overrides });
        expect(tick.status, tick.stderr).toBe(0);
        expect(tick.stderr).toContain("drift deferred");
        expect(tick.calls).not.toMatch(/systemctl|docker (build|stop|run|rm)/);
      };
      expectDrift({ STAMP: "" });
      expectDrift({ STAMP: "unknown" });
      expectDrift({ CLAUDE: "" });
      expectDrift({ FLUNCLE: "1.2.4" });
      const excluded = join(root, "docs/agents/hermes/scripts/excluded.sh");
      writeFileSync(excluded, "echo extra");
      expectDrift();
      rmSync(excluded);
      writeFileSync(script, "echo new");
      expectDrift();
      writeFileSync(script, "echo ok");
      writeFileSync(join(root, ".dockerignore"), "docs/agents/hermes/scripts/sweep.sh");
      expectDrift();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("a missing Dockerfile or failed fingerprint halts a restore before a build or host action", () => {
    const root = mkdtempSync(join(tmpdir(), "pin-watch-invalid-"));
    try {
      const result = runWatch(root, "--build-restore");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("missing");
      expect(result.calls).toBe("");
      mkdirSync(join(root, "docs/agents/hermes"), { recursive: true });
      writeFileSync(join(root, DOCKERFILE), 'COPY ["docs/agents/hermes", "/dest"]');
      const failed = runWatch(root, "--build-restore", { FAIL_SCRATCH: "1" });
      expect(failed.status).not.toBe(0);
      expect(failed.stdout).not.toContain("fingerprint:");
      expect(failed.calls).toBe("");
      const fallback = runWatch(root, "--build-restore");
      expect(fallback.status, fallback.stderr).toBe(0);
      expect(fallback.stderr).toContain("coarse fallback");
      expect(fallback.stdout).toContain("paths: docs/agents/hermes");
      expect(fallback.calls).toMatch(/^docker build --build-arg FLUNCLE_BAKED_FP=[a-f0-9]{64} /);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("covers every COPY source in the Hermes Dockerfile, continuation lines included", () => {
    const derived = derive(REPO_ROOT, DOCKERFILE);

    expect(derived).toEqual(dockerCopySources(readFileSync(join(REPO_ROOT, DOCKERFILE), "utf8")));

    for (const path of derived) {
      expect(existsSync(join(REPO_ROOT, path))).toBe(true);
    }
  });

  test("the fallback set covers every derived path, so a parse failure can only over-rebuild", () => {
    const source = readFileSync(PIN_WATCH, "utf8");
    const block = /BAKED_PATHS_FALLBACK=\(\n([\s\S]*?)\n\)/.exec(source)?.[1] ?? "";
    const fallback = block
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    expect(fallback.length).toBeGreaterThan(0);

    for (const path of derive(REPO_ROOT, DOCKERFILE)) {
      expect(fallback.some((root) => path === root || path.startsWith(`${root}/`))).toBe(true);
    }
  });

  test("joins continuations, skips flags, comments and --from stages, and trims trailing slashes", () => {
    const dir = mkdtempSync(join(tmpdir(), "pin-watch-baked-"));

    try {
      writeFileSync(
        join(dir, "Dockerfile"),
        [
          "FROM scratch",
          "COPY --chown=1000:1000 one.ts \\",
          "     two/ \\",
          "# a comment inside the continuation \\",
          "     three.ts /dest/",
          "copy four.ts /dest/four.ts",
          "COPY --from=builder \\",
          "     /built /dest/",
          "RUN echo COPY not-a-source.ts /dest/",
          "",
        ].join("\n"),
      );

      expect(derive(dir, "Dockerfile")).toEqual(["four.ts", "one.ts", "three.ts", "two"]);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
