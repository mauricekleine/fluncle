import { type CloudflareConfig } from "@cloudflare/vite-plugin";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { declareDevVarsAsSecrets, devServerSecretsFromDevVars } from "./dev-vars-secrets";

const config = {
  worker: {
    env: {
      R2_ACCOUNT_ID: { type: "text", value: "production-account" },
      VIDEOS: { name: "videos", type: "r2" },
    },
    name: "fluncle-web",
  },
} as unknown as CloudflareConfig;

describe("declareDevVarsAsSecrets", () => {
  it("binds every .dev.vars name as a local secret, overriding configured text values like Wrangler's .dev.vars did", () => {
    const declared = declareDevVarsAsSecrets(config, ["TURSO_DATABASE_URL", "R2_ACCOUNT_ID"]);

    expect(declared.worker.env).toEqual({
      R2_ACCOUNT_ID: { type: "secret" },
      TURSO_DATABASE_URL: { type: "secret" },
      VIDEOS: { name: "videos", type: "r2" },
    });
  });

  it("returns the configuration unchanged without a .dev.vars file", () => {
    expect(declareDevVarsAsSecrets(config, [])).toBe(config);
  });
});

describe("local Worker bindings", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "worker-bindings-"));
    writeFileSync(
      join(root, ".dev.vars.tpl"),
      "TURSO_DATABASE_URL=\nTURSO_AUTH_TOKEN=\nR2_ACCOUNT_ID=\n",
    );
    vi.stubEnv("CLOUDFLARE_INCLUDE_PROCESS_ENV", "true");
    vi.stubEnv("FLUNCLE_LOCAL_PREVIEW", undefined);
    vi.stubEnv("TURSO_DATABASE_URL", "fixture-url");
    vi.stubEnv("TURSO_AUTH_TOKEN", "fixture-value");
    vi.stubEnv("R2_ACCOUNT_ID", undefined);
    vi.stubEnv("UNRELATED_VARIABLE", "ambient");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { force: true, recursive: true });
  });

  async function bindings(command: "serve" | "build") {
    const local = devServerSecretsFromDevVars(root);
    await resolveConfig({ configFile: false, plugins: [local.plugin], root }, command);
    return local.config(config).worker.env;
  }

  it("binds only supplied template keys in process-only development", async () => {
    expect(await bindings("serve")).toEqual({
      ...config.worker.env,
      TURSO_AUTH_TOKEN: { type: "secret" },
      TURSO_DATABASE_URL: { type: "secret" },
    });

    vi.stubEnv("CLOUDFLARE_INCLUDE_PROCESS_ENV", undefined);
    expect(await bindings("serve")).toEqual(config.worker.env);
  });

  it("records local declarations for preview, with file precedence, and leaves production alone", async () => {
    vi.stubEnv("FLUNCLE_LOCAL_PREVIEW", "1");
    expect(await bindings("build")).toMatchObject({
      TURSO_AUTH_TOKEN: { type: "secret" },
      TURSO_DATABASE_URL: { type: "secret" },
    });

    writeFileSync(join(root, ".dev.vars"), "R2_ACCOUNT_ID=override\n");
    expect(await bindings("build")).toEqual({
      ...config.worker.env,
      R2_ACCOUNT_ID: { type: "secret" },
    });

    vi.stubEnv("FLUNCLE_LOCAL_PREVIEW", undefined);
    expect(await bindings("build")).toEqual(config.worker.env);
  });
});
