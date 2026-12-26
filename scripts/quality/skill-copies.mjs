#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repositoryRoot } from "./classifier.mjs";

const LOCK_PATH = "skills-lock.json";
const INSTALLED_ROOT = ".agents/skills";
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", "__pycache__"]);
const SKIPPED_FILES = new Set([".DS_Store"]);

function fileDigests(root) {
  const digests = new Map();
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(name)) {
          walk(path);
        }
      } else if (!SKIPPED_FILES.has(name)) {
        digests.set(
          relative(root, path),
          createHash("sha256").update(readFileSync(path)).digest("hex"),
        );
      }
    }
  };
  walk(root);
  return digests;
}

function sourcePath(root, name, source) {
  const declared = resolve(root, source);
  if (!existsSync(join(declared, "SKILL.md")) && existsSync(join(declared, name, "SKILL.md"))) {
    return join(declared, name);
  }
  return declared;
}

function compareCopies(name, source, installed) {
  const wanted = fileDigests(source);
  const found = fileDigests(installed);
  const paths = [...new Set([...wanted.keys(), ...found.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );
  return paths.flatMap((path) => {
    if (!found.has(path)) {
      return [`${name}: ${path} is only in the source`];
    }
    if (!wanted.has(path)) {
      return [`${name}: ${path} is only in the installed copy`];
    }
    return wanted.get(path) === found.get(path) ? [] : [`${name}: ${path} differs`];
  });
}

function collectSkillCopyDrift(root = repositoryRoot()) {
  const lockPath = join(root, LOCK_PATH);
  if (!existsSync(lockPath)) {
    return { findings: [], missingSourceNames: [], relinkNames: [] };
  }
  const { skills } = JSON.parse(readFileSync(lockPath, "utf8"));
  const findings = [];
  const missingSourceNames = [];
  const relinkNames = [];
  for (const [name, entry] of Object.entries(skills).sort(([a], [b]) => a.localeCompare(b))) {
    if (entry.sourceType !== "local") {
      continue;
    }
    const source = sourcePath(root, name, entry.source);
    const installed = join(root, INSTALLED_ROOT, name);
    if (!existsSync(source)) {
      findings.push(`${name}: source ${entry.source} is missing`);
      missingSourceNames.push(name);
    } else if (!existsSync(installed)) {
      findings.push(`${name}: ${INSTALLED_ROOT}/${name} is missing`);
      relinkNames.push(name);
    } else if (lstatSync(installed).isSymbolicLink()) {
      if (realpathSync(installed) !== realpathSync(source)) {
        findings.push(`${name}: ${INSTALLED_ROOT}/${name} links outside its source`);
        relinkNames.push(name);
      }
    } else {
      const copyFindings = compareCopies(name, source, installed);
      if (copyFindings.length > 0) {
        findings.push(...copyFindings);
        relinkNames.push(name);
      }
    }
  }
  return { findings, missingSourceNames, relinkNames };
}

export function findSkillCopyDrift(root = repositoryRoot()) {
  return collectSkillCopyDrift(root).findings;
}

export function runSkillCopiesGate(
  root = repositoryRoot(),
  write = (text) => {
    process.stdout.write(text);
  },
) {
  const { findings, missingSourceNames, relinkNames } = collectSkillCopyDrift(root);
  if (findings.length === 0) {
    write(`skills: every local skill's ${INSTALLED_ROOT} copy matches its source\n`);
    return 0;
  }
  const lines = [
    `skills: ${findings.length} installed-copy mismatches`,
    ...findings.map((finding) => `- ${finding}`),
  ];
  if (missingSourceNames.length > 0) {
    lines.push(
      "",
      `Restore the missing source directory under packages/skills first (carrying over any files from the ${INSTALLED_ROOT} copy before symlinking):`,
      ...missingSourceNames.map((name) => `  packages/skills/${name}`),
    );
  }
  if (relinkNames.length > 0) {
    lines.push(
      "",
      `Edit the source under packages/skills, carrying over any edit made only to the ${INSTALLED_ROOT} copy, then symlink ${INSTALLED_ROOT} to the source:`,
      ...relinkNames.map(
        (name) =>
          `  rm -rf ${INSTALLED_ROOT}/${name} && ln -s ../../packages/skills/${name} ${INSTALLED_ROOT}/${name}`,
      ),
    );
  }
  lines.push("");
  write(lines.join("\n"));
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = runSkillCopiesGate();
}
