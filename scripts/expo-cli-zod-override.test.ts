import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");
const mobileRequire = createRequire(join(root, "apps", "mobile", "package.json"));
const expoCliRoot = dirname(mobileRequire.resolve("@expo/cli/package.json"));
const expoCliRequire = createRequire(join(expoCliRoot, "package.json"));
const serverDir = join(expoCliRoot, "build", "src", "start", "server");

type ParseResult = {
  success: boolean;
  error?: { issues: { message: string }[]; message: string };
};
type Schema = { safeParse: (value: unknown) => ParseResult };

const { DevToolsPluginOutputSchema, PluginSchema } = expoCliRequire(
  join(serverDir, "DevToolsPlugin.schema.js"),
) as { DevToolsPluginOutputSchema: Schema; PluginSchema: Schema };
const { createMCPDevToolsExtensionSchema } = expoCliRequire(
  join(serverDir, "createMCPDevToolsExtensionSchema.js"),
) as { createMCPDevToolsExtensionSchema: (plugin: unknown) => Schema };

const plugin = {
  cliExtensions: {
    commands: [
      {
        environments: ["cli", "mcp"],
        name: "reload",
        parameters: [{ description: "Which screen", name: "target", type: "text" }],
        title: "Reload",
      },
    ],
    description: "Example",
    entryPoint: "cli.js",
  },
  packageName: "example-devtools",
  packageRoot: "/tmp/example-devtools",
};

describe("@expo/cli on the overridden Zod", () => {
  it("resolves a Zod release with the GHSA-mrhx-c7xc-m3w5 fix", () => {
    const zodPackage = JSON.parse(
      readFileSync(join(dirname(expoCliRequire.resolve("zod")), "package.json"), "utf8"),
    ) as { version: string };
    const [major = 0, minor = 0, patch = 0] = zodPackage.version.split(".").map(Number);

    expect(major).toBe(4);
    expect(minor * 1000 + patch).toBeGreaterThanOrEqual(6 * 1000 + 6);
  });

  it("accepts a valid devtools plugin and reports issues for an invalid one", () => {
    expect(PluginSchema.safeParse(plugin).success).toBe(true);

    const invalid = PluginSchema.safeParse({ ...plugin, packageName: "" });
    expect(invalid.success).toBe(false);
    expect(invalid.error?.issues.length).toBeGreaterThan(0);
    expect(typeof invalid.error?.message).toBe("string");
  });

  it("validates devtools command output lines", () => {
    const valid = DevToolsPluginOutputSchema.safeParse([
      { level: "info", text: "done", type: "text" },
      { type: "image", url: "https://example.com/shot.png" },
      { text: "clip", type: "audio", url: "https://example.com/clip.mp3" },
    ]);
    expect(valid.success).toBe(true);

    const invalid = DevToolsPluginOutputSchema.safeParse([{ type: "image", url: "not a url" }]);
    expect(invalid.success).toBe(false);
    expect(invalid.error?.issues.map((issue) => issue.message).join(", ")).not.toBe("");
  });

  it("builds a strict MCP tool schema from a plugin's commands", () => {
    const schema = createMCPDevToolsExtensionSchema(plugin);

    expect(schema.safeParse({ command: "reload", target: "home" }).success).toBe(true);
    expect(schema.safeParse({ command: "missing" }).success).toBe(false);
    expect(schema.safeParse({ command: "reload", extra: true }).success).toBe(false);
  });
});
