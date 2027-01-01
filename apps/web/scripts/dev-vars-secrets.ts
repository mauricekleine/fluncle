import { type CloudflareConfig } from "@cloudflare/vite-plugin";
import { parse } from "dotenv";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Plugin } from "vite";

export function declareDevVarsAsSecrets(
  config: CloudflareConfig,
  devVarsNames: readonly string[],
): CloudflareConfig {
  if (devVarsNames.length === 0) {
    return config;
  }

  const secrets = Object.fromEntries(
    devVarsNames.map((name) => [name, { type: "secret" as const }]),
  );

  return {
    ...config,
    worker: { ...config.worker, env: { ...config.worker.env, ...secrets } },
  };
}

function readDevVarsNames(root: string): string[] {
  const path = join(root, ".dev.vars");

  if (existsSync(path)) {
    return Object.keys(parse(readFileSync(path)));
  }

  if (process.env.CLOUDFLARE_INCLUDE_PROCESS_ENV !== "true") {
    return [];
  }

  const template = parse(readFileSync(join(root, ".dev.vars.tpl")));
  return Object.keys(template).filter((key) => process.env[key] !== undefined);
}

export function devServerSecretsFromDevVars(root: string): {
  config: (config: CloudflareConfig) => CloudflareConfig;
  plugin: Plugin;
} {
  let local = false;

  return {
    config: (config) => (local ? declareDevVarsAsSecrets(config, readDevVarsNames(root)) : config),
    plugin: {
      config(_, env) {
        local = env.command === "serve" || process.env.FLUNCLE_LOCAL_PREVIEW === "1";
      },
      enforce: "pre",
      name: "fluncle-dev-server-secrets-from-dev-vars",
    },
  };
}
