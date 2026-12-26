import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findSkillCopyDrift, runSkillCopiesGate } from "./skill-copies.mjs";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function write(root: string, path: string, contents: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), contents);
}

function fixture(skills: Record<string, { source: string; sourceType: string }>) {
  const root = mkdtempSync(join(tmpdir(), "fluncle-skill-copies-"));
  roots.push(root);
  write(root, "skills-lock.json", JSON.stringify({ skills, version: 2 }));
  return root;
}

function skill(root: string, base: string, files: Record<string, string>) {
  for (const [path, contents] of Object.entries(files)) {
    write(root, join(base, path), contents);
  }
}

test("identical copies pass, ignoring caches and upstream skills", () => {
  const root = fixture({
    "fluncle-x": { source: "./packages/skills/fluncle-x", sourceType: "local" },
    upstream: { source: "owner/repo", sourceType: "github" },
  });
  const files = { "SKILL.md": "x\n", "scripts/run.ts": "run\n" };
  skill(root, "packages/skills/fluncle-x", { ...files, "scripts/node_modules/dep.js": "dep\n" });
  skill(root, ".agents/skills/fluncle-x", { ...files, ".DS_Store": "finder\n" });
  skill(root, ".agents/skills/upstream", { "SKILL.md": "only installed\n" });

  expect(findSkillCopyDrift(root)).toEqual([]);
});

test("an edit to either copy alone fails and names the file and the symlink command", () => {
  const root = fixture({
    "fluncle-x": { source: "./packages/skills/fluncle-x", sourceType: "local" },
  });
  skill(root, "packages/skills/fluncle-x", {
    "SKILL.md": "new\n",
    "references/source-only.md": "s\n",
  });
  skill(root, ".agents/skills/fluncle-x", {
    "SKILL.md": "old\n",
    "references/installed-only.md": "i\n",
  });
  let output = "";

  expect(
    runSkillCopiesGate(root, (text) => {
      output += text;
    }),
  ).toBe(1);
  expect(findSkillCopyDrift(root)).toEqual([
    "fluncle-x: references/installed-only.md is only in the installed copy",
    "fluncle-x: references/source-only.md is only in the source",
    "fluncle-x: SKILL.md differs",
  ]);
  expect(output).toContain(
    "rm -rf .agents/skills/fluncle-x && ln -s ../../packages/skills/fluncle-x .agents/skills/fluncle-x",
  );
});

test("a missing copy fails and a link to the source passes", () => {
  const root = fixture({
    linked: { source: "./packages/skills/linked", sourceType: "local" },
    missing: { source: "./packages/skills/missing", sourceType: "local" },
  });
  skill(root, "packages/skills/linked", { "SKILL.md": "l\n" });
  skill(root, "packages/skills/missing", { "SKILL.md": "m\n" });
  mkdirSync(join(root, ".agents/skills"), { recursive: true });
  symlinkSync("../../packages/skills/linked", join(root, ".agents/skills/linked"));

  expect(findSkillCopyDrift(root)).toEqual(["missing: .agents/skills/missing is missing"]);
});

test("a missing source directory suppresses the destructive symlink command and directs restoring the source first", () => {
  const root = fixture({
    "missing-source": { source: "./packages/skills/missing-source", sourceType: "local" },
  });
  skill(root, ".agents/skills/missing-source", { "SKILL.md": "only installed copy\n" });
  let output = "";

  expect(
    runSkillCopiesGate(root, (text) => {
      output += text;
    }),
  ).toBe(1);
  expect(output).toContain("missing-source: source ./packages/skills/missing-source is missing");
  expect(output).toContain("Restore the missing source directory under packages/skills first");
  expect(output).toContain("packages/skills/missing-source");
  expect(output).not.toContain("rm -rf");
  expect(output).not.toContain("ln -s");
});

test("mixed missing-source and drifted skills only emit relink commands for skills whose source exists", () => {
  const root = fixture({
    drifted: { source: "./packages/skills/drifted", sourceType: "local" },
    "missing-source": { source: "./packages/skills/missing-source", sourceType: "local" },
  });
  skill(root, "packages/skills/drifted", { "SKILL.md": "new\n" });
  skill(root, ".agents/skills/drifted", { "SKILL.md": "old\n" });
  skill(root, ".agents/skills/missing-source", { "SKILL.md": "only installed copy\n" });
  let output = "";

  expect(
    runSkillCopiesGate(root, (text) => {
      output += text;
    }),
  ).toBe(1);
  expect(output).toContain("Restore the missing source directory under packages/skills first");
  expect(output).toContain("packages/skills/missing-source");
  expect(output).toContain(
    "rm -rf .agents/skills/drifted && ln -s ../../packages/skills/drifted .agents/skills/drifted",
  );
  expect(output).not.toContain("rm -rf .agents/skills/missing-source");
});
