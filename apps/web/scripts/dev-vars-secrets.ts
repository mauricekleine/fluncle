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

  return existsSync(path) ? Object.keys(parse(readFileSync(path))) : [];
}

export function devServerSecretsFromDevVars(root: string): {
  config: (config: CloudflareConfig) => CloudflareConfig;
  plugin: Plugin;
} {
  let command: "build" | "serve" = "build";

  return {
    config: (config) =>
      command === "serve" ? declareDevVarsAsSecrets(config, readDevVarsNames(root)) : config,
    plugin: {
      config(_, env) {
        command = env.command;
      },
      enforce: "pre",
      name: "fluncle-dev-server-secrets-from-dev-vars",
    },
  };
}
