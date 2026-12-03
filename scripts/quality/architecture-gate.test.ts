import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runArchitectureGate } from "./architecture-gate.mjs";

function gate(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "fluncle-architecture-gate-"));
  try {
    const tree = { "package.json": JSON.stringify({ name: "fixture", type: "module" }), ...files };
    for (const [path, content] of Object.entries(tree)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    let output = "";
    const status = runArchitectureGate(root, (text: string) => {
      output += text;
    });
    return { output, status };
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

const staticCycle = {
  "src/a.ts": 'import { b } from "./b";\nexport const a = () => b();\n',
  "src/b.ts": 'import { a } from "./a";\nexport const b = () => a;\n',
  "src/index.ts": 'export { a } from "./a";\n',
};

function baselineFor(files: Record<string, string>) {
  const found = /new import cycle (\S+):/.exec(gate(files).output)?.[1];
  return JSON.stringify({ cycles: [{ files: [], id: found, issue: 1 }] });
}

describe("architecture gate", () => {
  test("a runtime zone without an import rule fails the gate", () => {
    const { output, status } = gate({
      ".fallowrc.json": JSON.stringify({
        boundaries: {
          rules: [{ allow: ["feature"], from: "runtime" }],
          zones: [
            { name: "feature", patterns: ["apps/web/src/feature.ts"] },
            { name: "runtime", patterns: ["apps/web/src/**"] },
          ],
        },
      }),
      "apps/web/src/feature.ts": "export const feature = true;\n",
    });

    expect(status).toBe(1);
    expect(output).toContain('zone "feature" has no import rule');
  });

  test("a cycle closed through await import() fails the gate", () => {
    const { output, status } = gate({
      "src/a.ts": 'import { b } from "./b";\nexport const a = () => b();\n',
      "src/b.ts":
        'export async function b() {\n  const { a } = await import("./a");\n  return a;\n}\n',
      "src/index.ts": 'export { a } from "./a";\n',
    });
    expect(status).toBe(1);
    expect(output).toContain("new import cycle");
    expect(output).toContain("src/a.ts -> src/b.ts");
  });

  test("a baselined cycle passes, and the entry must go once the cycle is fixed", () => {
    const baseline = baselineFor(staticCycle);
    expect(gate({ ...staticCycle, "scripts/quality/cycle-baseline.json": baseline }).status).toBe(
      0,
    );

    const fixed = gate({
      "scripts/quality/cycle-baseline.json": baseline,
      "src/a.ts": "export const a = () => 1;\n",
      "src/index.ts": 'export { a } from "./a";\n',
    });
    expect(fixed.status).toBe(1);
    expect(fixed.output).toContain("fixed cycle still in scripts/quality/cycle-baseline.json (#1)");
  });
});
