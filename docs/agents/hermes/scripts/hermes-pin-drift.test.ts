import { describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const SCRIPT = join(REPO_ROOT, ".github", "scripts", "hermes-pin-drift.sh");
const DOCKERFILE = join(REPO_ROOT, "docs", "agents", "hermes", "Dockerfile");

const script = readFileSync(SCRIPT, "utf8");
const dockerfile = readFileSync(DOCKERFILE, "utf8");

function resolvePin(variable: string): string {
  const assignment = new RegExp(`^${variable}="\\$\\((.+)\\)"$`, "m").exec(script);

  if (!assignment?.[1]) {
    throw new Error(`${variable} is not assigned in hermes-pin-drift.sh`);
  }

  return execFileSync("bash", ["-c", assignment[1]], {
    encoding: "utf8",
    env: { ...process.env, DOCKERFILE },
  }).trim();
}

describe("hermes-pin-drift parses every pin it claims to watch", () => {
  const PINS: readonly { pattern: RegExp; variable: string }[] = [
    { pattern: /^\d+\.\d+\.\d+$/, variable: "CUR_FLUNCLE" },
    { pattern: /^\d+\.\d+\.\d+$/, variable: "CUR_BUN" },
    { pattern: /^\d+\.\d+\.\d+$/, variable: "CUR_NODE" },
    { pattern: /^\d{4}\.\d{2}\.\d{2}$/, variable: "CUR_YTDLP" },
    { pattern: /^sha256:[0-9a-f]{64}$/, variable: "CUR_BUN_DIGEST" },
    { pattern: /^sha256:[0-9a-f]{64}$/, variable: "CUR_NODE_DIGEST" },
  ];

  for (const { pattern, variable } of PINS) {
    it(`${variable} resolves to a well-formed version`, () => {
      const value = resolvePin(variable);

      expect(value).not.toBe("");
      expect(value).toMatch(pattern);
    });
  }

  it("guards every parsed pin, so a new one cannot skip the FATAL check", () => {
    const guard = /\[ -n "\$CUR_[\s\S]*?exit 1\s*\n\s*\}/.exec(script)?.[0] ?? "";

    for (const { variable } of PINS) {
      expect(guard).toContain(`$${variable}`);
    }
  });
});

describe("the fluncle version a run compares against", () => {
  const current = resolvePin("CUR_FLUNCLE");
  const [major = "", minor = ""] = current.split(".");
  const released = `${major}.${Number(minor) + 1}.0`;

  function runCheck(event: string, gh: string) {
    const bin = mkdtempSync(join(tmpdir(), "fluncle-pin-drift-"));
    const stubs = {
      curl: "exit 22",
      gh,
      npm: `echo ${current}`,
    };

    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }

    try {
      return spawnSync("bash", [SCRIPT, "--check"], {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: event,
          GITHUB_REPOSITORY: "owner/repo",
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          REPO_ROOT,
          RUNNER_TEMP: bin,
        },
      });
    } finally {
      rmSync(bin, { force: true, recursive: true });
    }
  }

  const releaseLookup = `[ "$1 $2" = "api repos/owner/repo/releases/latest" ] && echo v${released}`;

  it("a release-triggered run bumps to the GitHub release the Dockerfile downloads while npm still serves the previous version", () => {
    const result = runCheck("workflow_run", releaseLookup);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`| fluncle | ${current} | ${released} | SAFE → ${released} |`);
  });

  it("a scheduled run compares against the npm registry", () => {
    const result = runCheck("schedule", releaseLookup);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`| fluncle | ${current} | ${current} | current |`);
  });

  it("a release-triggered run fails when it cannot read the GitHub release", () => {
    const result = runCheck("workflow_run", "exit 1");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("FATAL: a release-triggered run reads fluncle");
  });
});

describe("the Claude Code pin belongs to the agent-layer sync PR", () => {
  it("pin-watch reads a well-formed version off the Dockerfile's claude-code line", () => {
    const pinWatch = readFileSync(
      join(REPO_ROOT, "docs", "agents", "hermes", "pin-watch", "rebuild-hermes.sh"),
      "utf8",
    );
    const reader = /^pin_from_dockerfile\(\) \{.+\}$/m.exec(pinWatch)?.[0] ?? "";

    expect(reader).not.toBe("");

    const version = execFileSync(
      "bash",
      ["-c", `${reader}\npin_from_dockerfile '@anthropic-ai\\/claude-code'`],
      {
        encoding: "utf8",
        env: { ...process.env, DOCKERFILE: "docs/agents/hermes/Dockerfile", REPO_DIR: REPO_ROOT },
      },
    ).trim();

    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(dockerfile).toContain(`RUN npm install -g @anthropic-ai/claude-code@${version}\n`);
  });

  it("hermes-pin-drift never rewrites it", () => {
    expect(script).not.toContain("claude-code");
  });
});

describe("the yt-dlp pin can actually be rewritten", () => {
  it("the literal `inplace` searches for is present in the Dockerfile", () => {
    const current = resolvePin("CUR_YTDLP");
    const downloadLine = dockerfile.split("\n").find((line) => line.includes("yt-dlp_linux")) ?? "";

    expect(downloadLine).toContain(`yt-dlp/releases/download/${current}/yt-dlp_linux`);
  });

  it("the apply branch rewrites that same marker", () => {
    expect(script).toContain(
      'inplace "$DOCKERFILE" "yt-dlp/releases/download/$CUR_YTDLP/yt-dlp_linux" "yt-dlp/releases/download/$APPLY_YTDLP/yt-dlp_linux"',
    );
  });
});

describe("yt-dlp is assessed as a calendar version", () => {
  function helper(expression: string): string {
    const helpers = /^ver_gt\(\).+?\n^major\(\).+?\n/ms.exec(script)?.[0] ?? "";

    expect(helpers).not.toBe("");

    return execFileSync("bash", ["-c", `${helpers}\n${expression}`], { encoding: "utf8" }).trim();
  }

  it("orders a year rollover correctly", () => {
    expect(helper("ver_gt 2027.01.01 2026.12.31 && echo newer || echo older")).toBe("newer");
  });

  it("would be held by the major brake, which is why the calendar flag exists", () => {
    expect(
      helper('[ "$(major 2027.01.01)" = "$(major 2026.12.31)" ] && echo same || echo differs'),
    ).toBe("differs");
  });

  it("is passed the calendar flag at its call site", () => {
    expect(script).toMatch(/^assess yt-dlp "\$CUR_YTDLP" "\$LATEST_YTDLP" calendar$/m);
  });

  it("skips the major brake only when that flag is set", () => {
    const brake =
      /if \[ -n "\$calendar" \] \|\| \[ "\$\(major "\$latest"\)" = "\$\(major "\$cur"\)" \]; then/.exec(
        script,
      );

    expect(brake).not.toBeNull();
  });
});

describe("bun is the base image", () => {
  function withFunction(name: string, expression: string, input: string): string {
    const body = new RegExp(`^${name}\\(\\) \\{[\\s\\S]+?^\\}$`, "m").exec(script)?.[0] ?? "";

    expect(body).not.toBe("");

    return execFileSync("bash", ["-c", `${body}\n${expression}`], {
      encoding: "utf8",
      input,
    }).trim();
  }

  it("the FROM line carries the tag and digest the apply branch rewrites together", () => {
    const from = dockerfile.split("\n").find((line) => line.startsWith("FROM ")) ?? "";

    const [, image] = from.split(/\s+/);

    expect(image).toBe(`oven/bun:${resolvePin("CUR_BUN")}-debian@${resolvePin("CUR_BUN_DIGEST")}`);
    expect(script).toContain(
      'inplace "$DOCKERFILE" "oven/bun:$CUR_BUN-debian@$CUR_BUN_DIGEST" "oven/bun:$APPLY_BUN-debian@$APPLY_BUN_DIGEST"',
    );
  });

  it("reads a published tag's digest from its Docker Hub record", () => {
    const record = JSON.stringify({ digest: "sha256:abc", name: "1.4.3-debian" });

    expect(withFunction("bun_image_digest", "bun_image_digest", record)).toBe("sha256:abc");
  });

  it("reads nothing for a tag Docker Hub does not carry yet", () => {
    expect(
      withFunction("bun_image_digest", "bun_image_digest", '{"message":"tag not found"}'),
    ).toBe("");
    expect(withFunction("bun_image_digest", "bun_image_digest", "not json")).toBe("");
  });
});

describe("node is digest-pinned from node:<ver>-trixie-slim", () => {
  function withFunction(name: string, expression: string, input: string): string {
    const body = new RegExp(`^${name}\\(\\) \\{[\\s\\S]+?^\\}$`, "m").exec(script)?.[0] ?? "";

    expect(body).not.toBe("");

    return execFileSync("bash", ["-c", `${body}\n${expression}`], {
      encoding: "utf8",
      input,
    }).trim();
  }

  function runNodeApply(options: { curlScript: string }) {
    const tmp = mkdtempSync(join(tmpdir(), "fluncle-node-drift-"));
    const bin = join(tmp, "bin");
    const repo = join(tmp, "repo");
    const outFile = join(tmp, "github_output");
    const curNode = resolvePin("CUR_NODE");
    const curBun = resolvePin("CUR_BUN");
    const curFluncle = resolvePin("CUR_FLUNCLE");

    mkdirSync(bin, { recursive: true });
    mkdirSync(join(repo, "docs", "agents", "hermes"), { recursive: true });
    writeFileSync(join(repo, "docs", "agents", "hermes", "Dockerfile"), dockerfile);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ packageManager: `bun@${curBun}` }));
    writeFileSync(join(repo, ".node-version"), `${curNode}\n`);
    writeFileSync(outFile, "");

    const stubs = {
      curl: options.curlScript,
      npm: `echo ${curFluncle}`,
    };

    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }

    try {
      const result = spawnSync("bash", [SCRIPT, "--apply"], {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: "schedule",
          GITHUB_OUTPUT: outFile,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          REPO_ROOT: repo,
          RUNNER_TEMP: tmp,
        },
      });

      return {
        dockerfileAfter: readFileSync(join(repo, "docs", "agents", "hermes", "Dockerfile"), "utf8"),
        nodeVersionAfter: readFileSync(join(repo, ".node-version"), "utf8"),
        output: readFileSync(outFile, "utf8"),
        result,
      };
    } finally {
      rmSync(tmp, { force: true, recursive: true });
    }
  }

  it("both COPY --from=node lines carry the tag and digest the apply branch rewrites together", () => {
    const copyLines = dockerfile.split("\n").filter((line) => line.startsWith("COPY --from=node:"));
    const expectedRef = `node:${resolvePin("CUR_NODE")}-trixie-slim@${resolvePin("CUR_NODE_DIGEST")}`;

    expect(copyLines.length).toBe(2);
    for (const line of copyLines) {
      expect(line).toContain(`--from=${expectedRef} `);
    }
    expect(script).toContain(
      'inplace "$DOCKERFILE" "node:$CUR_NODE-trixie-slim@$CUR_NODE_DIGEST" "node:$APPLY_NODE-trixie-slim@$APPLY_NODE_DIGEST"',
    );
  });

  it("picks the highest stable release in the pinned major line and ignores prereleases or other majors", () => {
    const index = JSON.stringify([
      { lts: false, version: "v27.0.0-alpha.0.2.0" },
      { lts: "Lithium", version: "v26.14.1" },
      { lts: "Lithium", version: "v26.14.0" },
      { lts: "Krypton", version: "v24.23.0" },
    ]);

    expect(withFunction("node_latest_in_major", "node_latest_in_major 26", index)).toBe("26.14.1");
    expect(withFunction("node_latest_in_major", "node_latest_in_major 24", index)).toBe("24.23.0");
    expect(withFunction("node_latest_in_major", "node_latest_in_major 28", index)).toBe("");
  });

  it("reads a published node tag's sha256 digest and rejects missing or malformed records", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const record = JSON.stringify({ digest, name: "26.14.0-trixie-slim" });

    expect(withFunction("node_image_digest", "node_image_digest", record)).toBe(digest);
    expect(
      withFunction("node_image_digest", "node_image_digest", '{"message":"tag not found"}'),
    ).toBe("");
    expect(withFunction("node_image_digest", "node_image_digest", '{"digest":"bad"}')).toBe("");
    expect(withFunction("node_image_digest", "node_image_digest", "not json")).toBe("");
  });

  it("rewrites both Dockerfile node COPY lines and .node-version on a same-major release", () => {
    const curNode = resolvePin("CUR_NODE");
    const [major = "26", minor = "14", patch = "0"] = curNode.split(".");
    const nextNode = `${major}.${minor}.${Number(patch) + 1}`;
    const nextDigest = `sha256:${"b".repeat(64)}`;
    const curBun = resolvePin("CUR_BUN");
    const curYtdlp = resolvePin("CUR_YTDLP");

    const { dockerfileAfter, nodeVersionAfter, output, result } = runNodeApply({
      curlScript: `
url="$2"
case "$url" in
  *oven-sh/bun/releases/latest*) echo '{"tag_name":"bun-v${curBun}"}' ;;
  *yt-dlp/yt-dlp/releases/latest*) echo '{"tag_name":"${curYtdlp}"}' ;;
  *nodejs.org/dist/index.json*) echo '[{"version":"v27.0.0-alpha.0.2.0"},{"version":"v${nextNode}"},{"version":"v${curNode}"}]' ;;
  *library/node/tags/${nextNode}-trixie-slim*) echo '{"digest":"${nextDigest}"}' ;;
  *) exit 22 ;;
esac`,
    });

    expect(result.status).toBe(0);
    expect(output).toContain("bumped=true");
    expect(output).toContain(`node ${nextNode}`);
    expect(nodeVersionAfter.trim()).toBe(nextNode);
    const matches = dockerfileAfter.match(
      new RegExp(
        `COPY --from=node:${nextNode.replaceAll(".", "\\.")}-trixie-slim@${nextDigest}`,
        "g",
      ),
    );
    expect(matches?.length).toBe(2);
  });

  it("refreshes the pinned multi-arch digest when the same node:<ver>-trixie-slim tag is rebuilt", () => {
    const curNode = resolvePin("CUR_NODE");
    const refreshedDigest = `sha256:${"c".repeat(64)}`;
    const curBun = resolvePin("CUR_BUN");
    const curYtdlp = resolvePin("CUR_YTDLP");

    const { dockerfileAfter, nodeVersionAfter, output, result } = runNodeApply({
      curlScript: `
url="$2"
case "$url" in
  *oven-sh/bun/releases/latest*) echo '{"tag_name":"bun-v${curBun}"}' ;;
  *yt-dlp/yt-dlp/releases/latest*) echo '{"tag_name":"${curYtdlp}"}' ;;
  *nodejs.org/dist/index.json*) echo '[{"version":"v${curNode}"}]' ;;
  *library/node/tags/${curNode}-trixie-slim*) echo '{"digest":"${refreshedDigest}"}' ;;
  *) exit 22 ;;
esac`,
    });

    expect(result.status).toBe(0);
    expect(output).toContain("bumped=true");
    expect(result.stderr).toContain("SAFE → digest refresh");
    expect(nodeVersionAfter.trim()).toBe(curNode);
    const matches = dockerfileAfter.match(
      new RegExp(
        `COPY --from=node:${curNode.replaceAll(".", "\\.")}-trixie-slim@${refreshedDigest}`,
        "g",
      ),
    );
    expect(matches?.length).toBe(2);
  });

  it("waits for the next run when nodejs.org ships before Docker Hub publishes -trixie-slim", () => {
    const curNode = resolvePin("CUR_NODE");
    const [major = "26", minor = "14", patch = "0"] = curNode.split(".");
    const nextNode = `${major}.${minor}.${Number(patch) + 1}`;
    const curBun = resolvePin("CUR_BUN");
    const curYtdlp = resolvePin("CUR_YTDLP");

    const { dockerfileAfter, nodeVersionAfter, output, result } = runNodeApply({
      curlScript: `
url="$2"
case "$url" in
  *oven-sh/bun/releases/latest*) echo '{"tag_name":"bun-v${curBun}"}' ;;
  *yt-dlp/yt-dlp/releases/latest*) echo '{"tag_name":"${curYtdlp}"}' ;;
  *nodejs.org/dist/index.json*) echo '[{"version":"v${nextNode}"},{"version":"v${curNode}"}]' ;;
  *library/node/tags/${nextNode}-trixie-slim*) exit 22 ;;
  *) exit 22 ;;
esac`,
    });

    expect(result.status).toBe(0);
    expect(output).toContain("bumped=false");
    expect(result.stderr).toContain("newer, image not published yet");
    expect(nodeVersionAfter.trim()).toBe(curNode);
    expect(dockerfileAfter).toBe(dockerfile);
  });

  it("the workflow stages .node-version alongside the Dockerfile", () => {
    const workflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "hermes-pin-drift.yml"),
      "utf8",
    );

    expect(workflow).toContain("git add docs/agents/hermes/Dockerfile package.json .node-version");
  });
});

describe("the brake report", () => {
  function withFunction(name: string, expression: string, input: string): string {
    const body = new RegExp(`^${name}\\(\\) \\{[\\s\\S]+?^\\}$`, "m").exec(script)?.[0] ?? "";

    expect(body).not.toBe("");

    return execFileSync("bash", ["-c", `${body}\n${expression}`], {
      encoding: "utf8",
      input,
    }).trim();
  }

  it("signs the brake items alone, so an unchanged brake yields the same signature", () => {
    const sign = (lines: string) => withFunction("brake_signature", "brake_signature", lines);
    const brake = "- **bun** `1.4.2` → `2.0.0` — major bump.\n";

    expect(sign(brake)).toMatch(/^[0-9a-f]{16}$/);
    expect(sign(brake)).toBe(sign(brake));
    expect(sign(brake)).not.toBe(sign("- **bun** `1.4.2` → `2.0.1` — major bump.\n"));
  });

  it("the issue body carries the signature the workflow compares against", () => {
    expect(script).toContain('echo "<!-- brake-signature: $BRAKE_SIGNATURE -->"');
    expect(script).toContain('emit "brake_signature=$BRAKE_SIGNATURE"');
  });

  it("the workflow skips a comment that would repeat the last report", () => {
    const workflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "hermes-pin-drift.yml"),
      "utf8",
    );

    expect(workflow).toContain("BRAKE_SIGNATURE: ${{ steps.drift.outputs.brake_signature }}");
    expect(workflow).toContain('grep -qF "brake-signature: $BRAKE_SIGNATURE"');
  });
});
