import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const REPO = resolve(import.meta.dir, "..");
const SCRIPT = join(REPO, "apps/ssh/deploy/fluncle-ssh-freshen.sh");
const PROCESS_TEST_TIMEOUT_MS = 20_000;
const roots: string[] = [];

const GO_CACHE = mkdtempSync(join(tmpdir(), "fluncle-ssh-freshen-gocache-"));
const GO_CACHE_WARM_TIMEOUT_MS = 120_000;

beforeAll(() => {
  const box = fixture();
  writeFileSync(join(box.stateDir, "deployed-sha"), `${box.sha}\n`);
  const warm = run(box.env, GO_CACHE_WARM_TIMEOUT_MS);
  if (warm.status !== 0) {
    throw new Error(`could not warm the shared Go cache: ${warm.stderr}`);
  }
}, GO_CACHE_WARM_TIMEOUT_MS);

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

afterAll(() => {
  rmSync(GO_CACHE, { force: true, recursive: true });
});

function fixture(
  options: {
    archiveSha?: string;
    minifiedRef?: boolean;
    objectType?: string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "fluncle-ssh-freshen-"));
  roots.push(root);
  const sha = "1234567890abcdef1234567890abcdef12345678";
  const archiveSha = options.archiveSha ?? sha;
  const fakeBin = join(root, "bin");
  const repoDir = join(root, "checkout");
  const stateDir = join(root, "state");
  const archiveDir = join(root, "archives");
  const tree = join(root, `fluncle-${archiveSha}`);
  const gitLog = join(root, "git.log");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  mkdirSync(join(tree, "apps/ssh"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });
  writeFileSync(join(tree, "apps/ssh/go.mod"), "module example.invalid/ssh\n");
  writeFileSync(join(tree, "apps/ssh/main.go"), "package main\nfunc main() {}\n");
  const ref = {
    object: { sha, type: options.objectType ?? "commit" },
    ref: "refs/heads/main",
  };
  writeFileSync(join(root, "ref.json"), JSON.stringify(ref, null, options.minifiedRef ? 0 : 2));
  const archive = join(archiveDir, sha);
  const tar = spawnSync("tar", ["-czf", archive, "-C", root, `fluncle-${archiveSha}`], {
    encoding: "utf8",
  });
  if (tar.status !== 0) {
    throw new Error(`fixture tar failed: ${tar.stderr}`);
  }
  writeFileSync(
    join(fakeBin, "git"),
    `#!/usr/bin/env bash\nprintf 'prompt=%s askpass=%s args=%s\\n' "\${GIT_TERMINAL_PROMPT:-}" "\${GIT_ASKPASS:-}" "$*" >>${JSON.stringify(gitLog)}\nprintf 'fatal: could not read Username for public repository\\nfatal: expected flush after ref listing\\n' >&2\nexit 1\n`,
  );
  chmodSync(join(fakeBin, "git"), 0o755);
  writeFileSync(join(fakeBin, "flock"), "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(join(fakeBin, "flock"), 0o755);

  const env = {
    GOPROXY: "off",
    GOTOOLCHAIN: "local",
    HOME: process.env.HOME ?? root,
    MISE_OFFLINE: "1",
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    SSHFRESHEN_APP_BIN: join(root, "terminal"),
    SSHFRESHEN_GO_CACHE: GO_CACHE,
    SSHFRESHEN_LOCK: join(root, "freshen.lock"),
    SSHFRESHEN_PUBLIC_ARCHIVE_BASE: pathToFileURL(archiveDir).href.replace(/\/$/, ""),
    SSHFRESHEN_PUBLIC_REF_URL: pathToFileURL(join(root, "ref.json")).href,
    SSHFRESHEN_REPO_DIR: repoDir,
    SSHFRESHEN_SERVICE_ENV: join(root, "service.env"),
    SSHFRESHEN_SHA_FILE: join(stateDir, "deployed-sha"),
    SSHFRESHEN_SOURCE_MANIFEST_FILE: join(stateDir, "deployed-source-manifest.sha256"),
    SSHFRESHEN_STATE_DIR: stateDir,
    TMPDIR: root,
  };
  return { env, gitLog, repoDir, root, sha, stateDir, tree };
}

function run(env: NodeJS.ProcessEnv, timeout = 15_000) {
  return spawnSync("bash", [SCRIPT], { encoding: "utf8", env, timeout });
}

function manifest(tree: string) {
  const paths = ["apps/ssh/go.mod", "apps/ssh/main.go"];
  return paths
    .map(
      (path) =>
        `${createHash("sha256")
          .update(readFileSync(join(tree, path)))
          .digest("hex")}  ${path}`,
    )
    .join("\n");
}

describe("SSH freshen public-source fallback", () => {
  it(
    "falls back without credentials when anonymous git prompts and verifies the exact archive commit",
    async () => {
      const box = fixture();
      writeFileSync(join(box.stateDir, "deployed-sha"), `${box.sha}\n`);

      const result = run(box.env);

      expect(result.status).toBe(0);
      expect(result.stderr).toContain("anonymous git sync failed; falling back");
      expect(result.stderr).toContain(`already at ${box.sha}`);
      expect(await Bun.file(box.gitLog).text()).toContain("prompt=0 askpass=/bin/false");
      expect(await Bun.file(box.gitLog).text()).toContain("credential.helper=");
      expect(await Bun.file(join(box.stateDir, "source/apps/ssh/main.go")).text()).toContain(
        "package main",
      );
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "accepts a minified GitHub commit-ref response",
    async () => {
      const box = fixture({ minifiedRef: true });
      writeFileSync(join(box.stateDir, "deployed-sha"), `${box.sha}\n`);

      const result = run(box.env);

      expect(result.status).toBe(0);
      expect(result.stderr).toContain(`already at ${box.sha}`);
      expect(await Bun.file(join(box.stateDir, "source/apps/ssh/main.go")).exists()).toBe(true);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "rejects a ref whose object is not a commit",
    async () => {
      const box = fixture({ minifiedRef: true, objectType: "tag" });

      const result = run(box.env);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("public main ref did not resolve to a commit SHA");
      expect(await Bun.file(join(box.stateDir, "source/apps/ssh/main.go")).exists()).toBe(false);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "keeps docs-only archive advances as a no-op using the successful-deploy manifest",
    () => {
      const box = fixture();
      writeFileSync(join(box.stateDir, "deployed-sha"), `${"0".repeat(40)}\n`);
      writeFileSync(
        join(box.stateDir, "deployed-source-manifest.sha256"),
        `${manifest(box.tree)}\n`,
      );

      const result = run(box.env);

      expect(result.status).toBe(0);
      expect(result.stderr).toContain("no compiled-source change");
      expect(result.stderr).toContain("no rebuild needed");
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "refuses an archive whose root does not carry the resolved commit",
    async () => {
      const box = fixture({ archiveSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });

      const result = run(box.env);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("public source archive identity did not match");
      expect(await Bun.file(join(box.stateDir, "source/apps/ssh/main.go")).exists()).toBe(false);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );
});

function deployFixture(failure = "") {
  const box = fixture();
  const bin = join(box.root, "bin");
  const executable = (name: string, body: string) =>
    writeFileSync(join(bin, name), body, { mode: 0o755 });
  const app = box.env.SSHFRESHEN_APP_BIN;
  const hostKey = join(box.root, "ssh_host_ed25519_key");
  const pin = hostKey + ".pub";
  const service = box.env.SSHFRESHEN_SERVICE_ENV;
  const receipt = box.env.SSHFRESHEN_SHA_FILE;
  const manifestPath = box.env.SSHFRESHEN_SOURCE_MANIFEST_FILE;
  const events = join(box.root, "events");
  const baseline = "0".repeat(40);
  writeFileSync(service, `FLUNCLE_SSH_PORT=22\nFLUNCLE_SSH_DATA_DIR=${box.root}\n`);
  writeFileSync(hostKey, "fixture");
  writeFileSync(pin, "trusted");
  writeFileSync(app, "previous", { mode: 0o755 });
  writeFileSync(receipt, baseline);
  writeFileSync(manifestPath, "old");
  writeFileSync(events, "");
  executable(
    "candidate",
    `#!/usr/bin/env bun
await Bun.write(process.env.FLUNCLE_SSH_DATA_DIR + "/ssh_host_ed25519_key.pub", "isolated");
Bun.serve({hostname:"127.0.0.1",port:Number(process.env.FLUNCLE_SSH_PORT),fetch:()=>new Response()});
`,
  );
  executable(
    "go",
    `#!/usr/bin/env bash
case "$4" in
  .) cp "$FIXTURE/bin/candidate" "$3";;
  ./deploy/ssh-smoke) cp "$FIXTURE/bin/probe" "$3";;
  *) PATH="\${PATH#*:}" exec go "$@";;
esac
`,
  );
  executable(
    "probe",
    `#!/usr/bin/env bash
set -eu
if [ "$1" != "$EXPECTED_PORT" ]; then
  [ "$(cat "$2")" = isolated ]
  echo candidate >> "$FIXTURE/events"
  [ "$FAILURE" != candidate ]
  exit 0
fi
[ "$(cat "$2")" = trusted ]
if ! [ -f "$FIXTURE/restarted" ]; then
  echo live >> "$FIXTURE/events"
  [ "$FAILURE" != live ]
elif cmp -s "$SSHFRESHEN_APP_BIN" "$FIXTURE/bin/candidate"; then
  echo swapped >> "$FIXTURE/events"
  [ "$FAILURE" != post-swap ] && [ "$FAILURE" != rollback ]
else
  echo restored >> "$FIXTURE/events"
  [ "$FAILURE" != rollback ]
fi
`,
  );
  executable(
    "systemctl",
    `#!/usr/bin/env bash
set -eu
echo "$1" >> "$FIXTURE/events"
if cmp -s "$SSHFRESHEN_APP_BIN" "$FIXTURE/bin/candidate"; then
  case "$1:$FAILURE" in
    restart:interrupt) kill -TERM "$PPID";;
    restart:restart|is-active:inactive) exit 1;;
    restart:drift) echo changed > "$FIXTURE/ssh_host_ed25519_key.pub";;
  esac
fi
if [ "$1" = restart ]; then touch "$FIXTURE/restarted"; fi
`,
  );
  executable("sleep", '#!/usr/bin/env bash\nif [ "$1" != 3 ]; then exec /bin/sleep "$@"; fi\n');
  const env = {
    ...box.env,
    EXPECTED_PORT: "22",
    FAILURE: failure,
    FIXTURE: box.root,
  };
  return { ...box, app, baseline, env, events, hostKey, manifestPath, pin, receipt, service };
}

describe("SSH freshen pinned deployments", () => {
  it.each(["configured", "default"])(
    "records the release only after checking all three servers with the %s service port",
    (port) => {
      const box = deployFixture();
      if (port === "default") {
        writeFileSync(box.service, `FLUNCLE_SSH_DATA_DIR=${box.root}\n`);
        box.env.EXPECTED_PORT = "2222";
      }
      const result = run(box.env);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(box.events, "utf8")).toBe(
        "candidate\nlive\nrestart\nis-active\nswapped\n",
      );
      expect(readFileSync(box.receipt, "utf8").trim()).toBe(box.sha);
      expect(readFileSync(box.manifestPath, "utf8").trim()).toBe(manifest(box.tree));
      expect(existsSync(box.app + ".prev")).toBe(false);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it.each([
    "candidate",
    "live",
    "missing pin",
    "missing key",
    "missing binary",
    "unresolved rollback",
  ])(
    "stops before swapping on %s",
    (failure) => {
      const box = deployFixture(failure);
      if (failure === "missing pin") {
        rmSync(box.pin);
      }
      if (failure === "missing key") {
        rmSync(box.hostKey);
      }
      if (failure === "unresolved rollback") {
        writeFileSync(box.app + ".prev", "last known good");
      }
      if (failure === "missing binary") {
        rmSync(box.app);
      }
      const result = run(box.env);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("pre-smoke failed");
      expect(readFileSync(box.events, "utf8")).not.toContain("restart");
      if (failure === "unresolved rollback") {
        expect(readFileSync(box.app + ".prev", "utf8")).toBe("last known good");
      }
      expect(readFileSync(box.receipt, "utf8")).toBe(box.baseline);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it.each(["post-swap", "restart", "inactive", "interrupt", "rollback"])(
    "restores and rechecks the previous binary on %s",
    (failure) => {
      const box = deployFixture(failure);
      const result = run(box.env);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        failure === "rollback" ? "rollback failed" : "rolled back after a failed deploy",
      );
      expect(readFileSync(box.app, "utf8")).toBe("previous");
      expect(readFileSync(box.events, "utf8")).toEndWith("restart\nis-active\nrestored\n");
      expect(readFileSync(box.receipt, "utf8")).toBe(box.baseline);
      expect(readFileSync(box.manifestPath, "utf8")).toBe("old");
      expect(existsSync(box.app + ".prev")).toBe(failure === "rollback");
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "never accepts a replacement public key as the rollback pin",
    () => {
      const box = deployFixture("drift");
      const result = run(box.env);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("rollback failed");
      expect(readFileSync(box.events, "utf8")).toBe(
        "candidate\nlive\nrestart\nis-active\nrestart\nis-active\n",
      );
      expect(readFileSync(box.app, "utf8")).toBe("previous");
      expect(readFileSync(box.app + ".prev", "utf8")).toBe("previous");
      expect(readFileSync(box.receipt, "utf8")).toBe(box.baseline);
      expect(readFileSync(box.manifestPath, "utf8")).toBe("old");
    },
    PROCESS_TEST_TIMEOUT_MS,
  );
});
