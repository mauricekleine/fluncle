import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  patchedDependencies?: Record<string, string>;
};
const lock = readFileSync(join(root, "bun.lock"), "utf8");

const entries = Object.entries(pkg.patchedDependencies ?? {});

describe("patchedDependencies", () => {
  it("has at least the Remotion TS7 patch (drop this test only with the last patch)", () => {
    expect(entries.length).toBeGreaterThan(0);
  });

  for (const [key, patchPath] of entries) {
    const at = key.lastIndexOf("@");
    const name = key.slice(0, at);
    const version = key.slice(at + 1);

    it(`${key} still resolves in bun.lock (a version bump must re-key the patch)`, () => {
      expect(lock).toContain(`"${name}@${version}"`);
    });

    it(`${key} is actually applied in node_modules`, () => {
      const marker = "PATCHED (fluncle)";
      const patch = readFileSync(join(root, patchPath), "utf8");
      expect(patch).toContain(marker);

      const touched = [...patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1] ?? "");
      expect(touched.length).toBeGreaterThan(0);
      const applied = touched.some((file) =>
        readFileSync(join(root, "node_modules", name, file), "utf8").includes(marker),
      );
      expect(applied, `${key}: no touched file carries the marker — patch detached`).toBe(true);
    });
  }

  it("keeps the shadcn CLI bundle loadable", async () => {
    const shadcn = await Bun.build({
      entrypoints: [join(root, "node_modules", "shadcn", "dist", "index.js")],
      target: "bun",
    });
    expect(shadcn.success, shadcn.logs.map((log) => log.message).join("\n")).toBe(true);
  });
});
