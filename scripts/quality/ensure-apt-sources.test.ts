import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(import.meta.dir, "ensure-apt-sources.sh");
const sourceDir = "etc/apt/sources.list.d";

function withRunner(files: Record<string, string>, check: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "fluncle-apt-"));
  try {
    for (const [file, contents] of Object.entries({
      "etc/os-release": 'ID=ubuntu\nVERSION_CODENAME="resolute"\n',
      [`${sourceDir}/microsoft.list`]:
        "deb https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n",
      ...files,
    })) {
      const path = join(root, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    }
    check(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

function restoreSources(root: string) {
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: { ...process.env, APT_ROOT: root },
  });
  expect(result.status, result.stderr).toBe(0);
}

const runnerMirrors = {
  "etc/apt/apt-mirrors.txt": "http://azure.archive.ubuntu.com/ubuntu/\n",
};

test("restores Ubuntu binary sources on a runner with only the Microsoft source", () => {
  withRunner({ ...runnerMirrors, [`${sourceDir}/ubuntu.sources`]: "" }, (root) => {
    restoreSources(root);
    const sources = join(root, sourceDir);
    const fallback = join(sources, "fluncle-ubuntu.sources");
    const uri =
      process.arch === "arm64"
        ? "https://ports.ubuntu.com/ubuntu-ports"
        : "https://archive.ubuntu.com/ubuntu";
    expect(readFileSync(fallback, "utf8")).toBe(
      [
        "Types: deb",
        `URIs: ${uri}`,
        "Suites: resolute resolute-updates resolute-security",
        "Components: main universe",
        "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
        "",
      ].join("\n"),
    );
    expect(readFileSync(join(sources, "ubuntu.sources"), "utf8")).toBe("");
    const timestamp = new Date("2026-01-01T00:00:00Z");
    utimesSync(fallback, timestamp, timestamp);
    restoreSources(root);
    expect(readdirSync(sources).sort()).toEqual([
      "fluncle-ubuntu.sources",
      "microsoft.list",
      "ubuntu.sources",
    ]);
    expect(statSync(fallback).mtimeMs).toBe(timestamp.getTime());
  });
});

const healthySources: Record<string, string>[] = [
  {
    ...runnerMirrors,
    [`${sourceDir}/ubuntu.sources`]:
      "Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: resolute resolute-updates resolute-security\nComponents: main universe\n",
  },
  {
    "etc/apt/sources.list":
      "deb [arch=amd64] http://archive.ubuntu.com/ubuntu/ resolute main universe\n",
  },
  {
    [`${sourceDir}/ubuntu.list`]:
      "deb http://ports.ubuntu.com/ubuntu-ports resolute main universe\n",
  },
];

test.each(healthySources)("preserves an existing Ubuntu binary source %#", (files) => {
  withRunner(files, (root) => {
    restoreSources(root);
    expect(readdirSync(join(root, sourceDir))).not.toContain("fluncle-ubuntu.sources");
    for (const [file, contents] of Object.entries(files)) {
      expect(readFileSync(join(root, file), "utf8")).toBe(contents);
    }
  });
});

test("restores the archive when Ubuntu entries are disabled or source-only", () => {
  withRunner(
    {
      "etc/apt/sources.list": "# deb http://archive.ubuntu.com/ubuntu resolute main universe\n",
      [`${sourceDir}/ubuntu.sources`]:
        "Types: deb\nURIs: http://archive.ubuntu.com/ubuntu\nEnabled: no\n\nTypes: deb-src\nURIs: http://archive.ubuntu.com/ubuntu\n",
    },
    (root) => {
      restoreSources(root);
      expect(readdirSync(join(root, sourceDir))).toContain("fluncle-ubuntu.sources");
    },
  );
});
