import { spawnSync } from "node:child_process";

const coverage = process.env.FLUNCLE_VITEST_COVERAGE ?? "true";
const arguments_ = process.argv.slice(2);

const result = spawnSync(
  "node",
  ["../../node_modules/vitest/vitest.mjs", "run", `--coverage.enabled=${coverage}`, ...arguments_],
  { stdio: "inherit" },
);
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status ?? 1);
