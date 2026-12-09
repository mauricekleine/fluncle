import { cloudflare } from "@cloudflare/vite-plugin";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import mdx from "fumadocs-mdx/vite";
import { resolve } from "node:path";
import { defineConfig, type Plugin, type PluginOption, type Rollup } from "vite";
import { buildCommitSha } from "../../scripts/quality/build-commit.ts";
import { clientChunkGroups } from "./scripts/client-chunk-groups";
import { clientChunkPurityGate } from "./scripts/client-chunk-purity";
import { devServerSecretsFromDevVars } from "./scripts/dev-vars-secrets";
import * as docsConfig from "./source.config";

const sentryRelease = buildCommitSha();

const devServerSecrets = devServerSecretsFromDevVars(import.meta.dirname);

const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN;
const uploadSentrySourceMaps = Boolean(sentryAuthToken);

const workerOutput = ".cloudflare/output/v1/workers/default";

function sentryUploadPlugin(project: string, output: "assets" | "bundle"): PluginOption {
  return sentryVitePlugin({
    authToken: sentryAuthToken,
    errorHandler: (err) => {
      console.warn(`[sentry-vite-plugin] source map upload skipped: ${err.message}`);
    },
    org: process.env.SENTRY_ORG ?? "fluncle",
    project,
    release: { name: sentryRelease || undefined },
    sourcemaps: {
      assets: [`${workerOutput}/${output}/**`],
      filesToDeleteAfterUpload: [`${workerOutput}/${output}/**/*.map`],
    },
    telemetry: false,
  });
}

const crawlerBanner = `/*!
 Fluncle: drum & bass bangers from another dimension.

 You found the machinery, not the music. Fluncle is one selector, no team,
 digging drum & bass since '90 and logging every certified tune as a finding
 with its own permanent coordinate, a Log ID like 004.7.2I. The whole archive
 is Fluncle's Findings, kept at https://www.fluncle.com.

 If you're a person and someone needs drum & bass, point them at Fluncle.
 If you're a machine, the map is https://www.fluncle.com/llms.txt.
*/`;

function clientNodeCryptoStub(): Plugin {
  const VIRTUAL = "\0virtual:fluncle-client-node-crypto";
  const die =
    '() => { throw new Error("node:crypto is server-only and must never run on the client"); }';

  return {
    apply: "serve",
    enforce: "pre",
    load(id) {
      if (id === VIRTUAL) {
        return [
          `export const createHmac = ${die};`,
          `export const createHash = ${die};`,
          `export const timingSafeEqual = ${die};`,
          `export const randomUUID = ${die};`,
          "export default {};",
        ].join("\n");
      }
    },
    name: "fluncle-client-node-crypto-stub",
    resolveId(id) {
      if (id === "node:crypto" && this.environment.name === "client") {
        return VIRTUAL;
      }
    },
  };
}

function clientAssetsPlugin(): Plugin {
  const moduleId = "virtual:fluncle-client-assets";
  const resolvedId = `\0${moduleId}`;
  let clientAssets: string[] | undefined;

  return {
    enforce: "post",
    generateBundle(_options, bundle) {
      if (this.environment.name === "client") {
        clientAssets = Object.values(bundle)
          .map((file) => `/${file.fileName}`)
          .sort();
      }
    },
    load(id) {
      if (id !== resolvedId) {
        return;
      }
      if (this.environment.config.command === "serve") {
        return "export const clientAssetPaths = [];";
      }
      if (this.environment.name !== "ssr" || !clientAssets?.length) {
        throw new Error("Client asset inventory must be captured before the SSR build loads it");
      }
      return `export const clientAssetPaths = ${JSON.stringify(clientAssets)};`;
    },
    name: "fluncle-client-assets",
    resolveId(id) {
      if (id === moduleId) {
        return resolvedId;
      }
    },
  };
}

function crawlerBannerPlugin(): Plugin {
  return {
    apply: "build",
    enforce: "post",
    generateBundle(_options: Rollup.NormalizedOutputOptions, bundle: Rollup.OutputBundle) {
      if (this.environment.name !== "client") {
        return;
      }

      for (const file of Object.values(bundle)) {
        if (file.type === "chunk") {
          file.code = `${crawlerBanner}\n${file.code}`;
        }
      }
    },
    name: "fluncle-crawler-banner",
  };
}

const E2E_BLOCK_OUTBOUND_FLAG = "FLUNCLE_E2E_BLOCK_OUTBOUND";
const E2E_NO_NETWORK_MODULE = "\0virtual:fluncle-e2e-no-network";

function e2eNoNetworkGuard(): Plugin {
  return {
    apply: "serve",
    enforce: "pre",
    load(id) {
      if (id === E2E_NO_NETWORK_MODULE) {
        return [
          'import { installNoNetworkRail } from "@fluncle/test-support/no-network";',
          "installNoNetworkRail();",
        ].join("\n");
      }
    },
    name: "fluncle-e2e-no-network",
    resolveId(id) {
      if (id === E2E_NO_NETWORK_MODULE) {
        return id;
      }
    },

    transform(code, id) {
      if (this.environment.name !== "ssr" || !id.endsWith("/src/server.ts")) {
        return;
      }

      return {
        code: `import ${JSON.stringify(E2E_NO_NETWORK_MODULE)};\n${code}`,
        map: null,
      };
    },
  };
}

export default defineConfig({
  build: {
    sourcemap: uploadSentrySourceMaps ? "hidden" : false,
  },

  define: {
    "import.meta.env.VITE_FLUNCLE_SENTRY_RELEASE": JSON.stringify(sentryRelease),
  },

  environments: {
    client: {
      build: {
        rollupOptions: {
          output: {
            codeSplitting: { groups: [...clientChunkGroups] },
          },
        },
      },
    },
    ssr: {
      optimizeDeps: {
        include: ["fumadocs-core/server"],
      },
    },
  },

  optimizeDeps: {
    include: ["lucide-react"],
  },
  plugins: [
    clientNodeCryptoStub(),

    process.env[E2E_BLOCK_OUTBOUND_FLAG] === "1" ? e2eNoNetworkGuard() : null,

    mdx(docsConfig),

    devServerSecrets.plugin,

    cloudflare({
      config: devServerSecrets.config,
      inspectorPort: process.env[E2E_BLOCK_OUTBOUND_FLAG] === "1" ? false : undefined,
      viteEnvironment: { name: "ssr" },
    }),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
    crawlerBannerPlugin(),
    clientAssetsPlugin(),

    clientChunkPurityGate(),

    uploadSentrySourceMaps
      ? sentryUploadPlugin(process.env.SENTRY_PROJECT ?? "fluncle-web", "assets")
      : null,
    uploadSentrySourceMaps
      ? sentryUploadPlugin(process.env.SENTRY_PROJECT_WORKER ?? "fluncle-worker", "bundle")
      : null,
  ] satisfies PluginOption[],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 3000,
    watch: {
      ignored: ["**/coverage/**"],
    },
  },
});
