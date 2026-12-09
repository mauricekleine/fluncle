import { type CloudflareConfig } from "@cloudflare/vite-plugin";
import { describe, expect, it } from "vitest";

import { declareDevVarsAsSecrets } from "./dev-vars-secrets";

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
