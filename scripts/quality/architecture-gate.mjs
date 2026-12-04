#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repositoryRoot } from "./classifier.mjs";

const FALLOW_CONFIG_PATH = ".fallowrc.json";
const ZONES_WITHOUT_IMPORT_RULES = new Set([
  "web-and-hermes-tests",
  "web-scripts",
  "video-pipeline",
]);

const CYCLE_BASELINE_PATH = "scripts/quality/cycle-baseline.json";

const CYCLE_KINDS = ["circular_dependencies", "re_export_cycles", "package_cycles"];
const VIOLATION_KINDS = [
  "boundary_violations",
  "boundary_coverage_violations",
  "boundary_call_violations",
  "policy_violations",
];

function findZonesWithoutImportRules(root) {
  const path = join(root, FALLOW_CONFIG_PATH);
  if (!existsSync(path)) {
    return [];
  }
  const { boundaries } = JSON.parse(readFileSync(path, "utf8"));
  const ruleSources = new Set(boundaries?.rules?.map((rule) => rule.from));
  return (boundaries?.zones ?? []).filter(
    (zone) => !ruleSources.has(zone.name) && !ZONES_WITHOUT_IMPORT_RULES.has(zone.name),
  );
}

function readCycleBaseline(root) {
  const path = join(root, CYCLE_BASELINE_PATH);
  if (!existsSync(path)) {
    return [];
  }
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  for (const entry of parsed.cycles) {
    if (typeof entry.id !== "string" || !Number.isInteger(entry.issue)) {
      throw new Error(
        `${CYCLE_BASELINE_PATH}: every cycle needs an id and the issue that keeps it`,
      );
    }
  }
  return parsed.cycles;
}

function describeFinding(finding) {
  if (Array.isArray(finding.files)) {
    return finding.files.join(" -> ");
  }
  return JSON.stringify(finding);
}

function evaluateArchitecture(report, baseline) {
  const known = new Set(baseline.map((entry) => entry.id));
  const found = CYCLE_KINDS.flatMap((kind) => report[kind] ?? []);
  const foundIds = new Set(found.map((finding) => finding.finding_id));
  return {
    newCycles: found.filter((finding) => !known.has(finding.finding_id)),
    staleEntries: baseline.filter((entry) => !foundIds.has(entry.id)),
    violations: VIOLATION_KINDS.flatMap((kind) =>
      (report[kind] ?? []).map((finding) => ({ finding, kind })),
    ),
  };
}

function formatArchitectureResult(result) {
  const lines = [];
  for (const finding of result.newCycles) {
    lines.push(`new import cycle ${finding.finding_id}: ${describeFinding(finding)}`);
  }
  for (const entry of result.staleEntries) {
    lines.push(
      `fixed cycle still in ${CYCLE_BASELINE_PATH} (#${entry.issue}): ${entry.id}; delete its entry`,
    );
  }
  for (const { finding, kind } of result.violations) {
    lines.push(`${kind}: ${JSON.stringify(finding)}`);
  }
  return lines;
}

function runFallow(root) {
  const result = spawnSync(
    join(repositoryRoot(), "node_modules/.bin/fallow"),
    ["architecture", "--format", "json", "--quiet"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(
      `fallow architecture exited ${result.status}: ${result.stdout}${result.stderr}`,
    );
  }
  return JSON.parse(result.stdout);
}

export function runArchitectureGate(
  root = repositoryRoot(),
  write = (text) => {
    process.stdout.write(text);
  },
) {
  const missingRules = findZonesWithoutImportRules(root);
  if (missingRules.length > 0) {
    for (const zone of missingRules) {
      write(
        `${FALLOW_CONFIG_PATH}: zone "${zone.name}" has no import rule; add a boundaries.rules entry with from: "${zone.name}"\n`,
      );
    }
    return 1;
  }
  const baseline = readCycleBaseline(root);
  const result = evaluateArchitecture(runFallow(root), baseline);
  const lines = formatArchitectureResult(result);
  if (lines.length > 0) {
    write(`${lines.join("\n")}\n`);
    return 1;
  }
  write(
    `architecture: no new import cycles; ${baseline.length} baselined, no boundary violations\n`,
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = runArchitectureGate();
}
