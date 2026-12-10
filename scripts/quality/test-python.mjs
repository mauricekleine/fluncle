import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const tests = execFileSync(
  "git",
  [
    "ls-files",
    "-z",
    "--deduplicate",
    "--",
    ":(glob)packages/skills/**/test_*.py",
    ":(glob)packages/live/**/test_*.py",
    ":(glob)scripts/discovery/**/test_*.py",
  ],
  { cwd, encoding: "utf8" },
)
  .split("\0")
  .filter((path) => path && existsSync(join(cwd, path)));

if (tests.length === 0) {
  throw new Error("No tracked Python test files found");
}

const result = spawnSync(
  "uv",
  [
    "run",
    "--no-project",
    "--python",
    "3.11.15",
    "--with",
    "pytest==8.4.2",
    "--with",
    "numpy==2.4.4",
    "python",
    "-B",
    "-m",
    "pytest",
    "-q",
    "-p",
    "no:cacheprovider",
    "--",
    ...tests,
  ],
  { cwd, stdio: "inherit" },
);

if (result.error) {
  throw result.error;
}
process.exitCode = result.status ?? 1;
