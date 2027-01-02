import * as Sentry from "@sentry/cloudflare";
import { exceptionFromError, type SamplingContext, type StreamedSpanJSON } from "@sentry/core";
import { describe, expect, it } from "vitest";
import {
  libsqlGatewayError,
  libsqlStatementError,
  libsqlStorageFailures,
} from "../../test/libsql-errors";
import {
  scrubLegacyReceiptCoordinate,
  scrubServerSentryEvent,
  scrubServerSentrySpan,
  serverSentryIntegrations,
  serverSentryScrubHooks,
  serverTracesSampler,
  shouldCreateSpanForRequest,
} from "./sentry-options";

const HUMAN_UA = "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36";

function streamedSpan(
  overrides: Partial<StreamedSpanJSON> & Pick<StreamedSpanJSON, "attributes" | "name">,
): StreamedSpanJSON {
  return {
    is_segment: false,
    span_id: "1",
    start_timestamp: 1,
    status: "ok",
    trace_id: "1",
    ...overrides,
  };
}

function asStreamedRequestContext(context: SamplingContext): SamplingContext {
  const [method, path] = context.name.split(" ");

  return path === undefined
    ? context
    : { ...context, attributes: { ...context.attributes, "url.path": path }, name: method ?? "" };
}

describe("Worker trace sampling priority", () => {
  const human = { "server.address": "www.fluncle.com", "user_agent.original": HUMAN_UA };
  it.each<[string, SamplingContext, number]>([
    [
      "noise beats search and sampled parents",
      { attributes: human, name: "GET /health/search", parentSampled: true },
      0,
    ],
    [
      "local search is excluded",
      {
        attributes: { ...human, "server.address": "127.0.0.1" },
        name: "GET /search",
        parentSampled: true,
      },
      0,
    ],
    [
      "preview admin is excluded",
      {
        attributes: { ...human, "server.address": "app.workers.dev" },
        name: "GET /api/v1/admin/search",
      },
      0,
    ],
    [
      "admission has no diagnostic sample",
      { attributes: human, name: "POST /api/v1/admin/database-admission", parentSampled: true },
      0,
    ],
    [
      "admin search is a trickle",
      { attributes: human, name: "GET /api/v1/admin/search", parentSampled: true },
      0.01,
    ],
    [
      "automated admin keeps the trickle",
      {
        attributes: { ...human, "user_agent.original": "curl/8" },
        name: "GET /api/v1/admin/tracks",
        parentSampled: false,
      },
      0.01,
    ],
    [
      "bots cannot force search tracing",
      {
        attributes: { ...human, "user_agent.original": "Googlebot" },
        name: "GET /search",
        parentSampled: true,
      },
      0,
    ],
    [
      "missing UA is automated",
      { attributes: { "server.address": "fluncle.com" }, name: "GET /search" },
      0,
    ],
    [
      "sampled human parents stay connected",
      { attributes: human, name: "POST /_serverFn/x", parentSampled: true },
      1,
    ],
    [
      "unsampled human search parents stay unsampled",
      { attributes: human, name: "GET /search", parentSampled: false },
      0,
    ],
    ["recommendations have full sampling", { attributes: human, name: "GET /recommendations" }, 1],
    ["search has full sampling", { attributes: human, name: "GET /search" }, 1],
    ["frontier has full sampling", { attributes: human, name: "GET /frontier" }, 1],
    [
      "human public pages have baseline sampling",
      { attributes: human, name: "GET /track/x" },
      0.05,
    ],
    ["operator HTML has baseline sampling", { attributes: human, name: "GET /admin" }, 0.05],
    ["unknown hosts are excluded", { attributes: {}, name: "GET /track/x" }, 0],
    [
      "full URL can supply the host",
      {
        attributes: { "url.full": "https://fluncle.com/track/x", "user_agent.original": HUMAN_UA },
        name: "GET /track/x",
      },
      0.05,
    ],
    [
      "normalized request can supply the host",
      {
        attributes: { "user_agent.original": HUMAN_UA },
        name: "GET /track/x",
        normalizedRequest: { url: "https://mirror.onion/track/x" },
      },
      0.05,
    ],
    [
      "normalized local requests are excluded",
      {
        attributes: { "user_agent.original": HUMAN_UA },
        name: "GET /search",
        normalizedRequest: { url: "http://127.0.0.1:8788/search" },
      },
      0,
    ],
  ])("%s", (_description, context, expected) => {
    expect(serverTracesSampler(asStreamedRequestContext(context))).toBe(expected);
  });

  it("reads the route from url.path because a streamed request span is named by its method alone", () => {
    expect(
      serverTracesSampler({
        attributes: { ...human, "url.path": "/health" },
        name: "GET",
        parentSampled: true,
      }),
    ).toBe(0);
    expect(
      serverTracesSampler({ attributes: { ...human, "url.path": "/search" }, name: "GET" }),
    ).toBe(1);
  });

  it("falls back to the span name for a root span without a request path", () => {
    expect(serverTracesSampler({ attributes: human, name: "GET /search" })).toBe(1);
  });
});

describe("Worker event environments follow the request host", () => {
  it.each([
    ["http://127.0.0.1:8788/track/x", "local"],
    ["https://www.fluncle.com/track/x", "production"],
    ["https://app.workers.dev/track/x", "preview"],
  ])("labels errors and streamed request segments from %s as %s", (url, environment) => {
    expect(
      serverSentryScrubHooks.beforeSend({
        environment: "production",
        request: { url },
        type: undefined,
      }).environment,
    ).toBe(environment);
    expect(
      serverSentryScrubHooks.beforeSendSpan(
        streamedSpan({
          attributes: { "sentry.environment": "production", "url.full": url },
          is_segment: true,
          name: "GET",
        }),
      ).attributes["sentry.environment"],
    ).toBe(environment);
  });

  it("labels a segment without url.full from its server address", () => {
    expect(
      serverSentryScrubHooks.beforeSendSpan(
        streamedSpan({
          attributes: { "sentry.environment": "production", "server.address": "127.0.0.1" },
          is_segment: true,
          name: "GET",
        }),
      ).attributes["sentry.environment"],
    ).toBe("local");
  });

  it("preserves the environment when there is no request URL or the span is a child", () => {
    expect(
      serverSentryScrubHooks.beforeSend({ environment: "custom", type: undefined }).environment,
    ).toBe("custom");
    expect(
      serverSentryScrubHooks.beforeSendSpan(
        streamedSpan({
          attributes: { "sentry.environment": "custom" },
          is_segment: true,
          name: "GET",
        }),
      ).attributes["sentry.environment"],
    ).toBe("custom");
    expect(
      serverSentryScrubHooks.beforeSendSpan(
        streamedSpan({
          attributes: { "sentry.environment": "custom", "url.full": "http://127.0.0.1/x" },
          name: "fetch",
        }),
      ).attributes["sentry.environment"],
    ).toBe("custom");
  });
});

describe("serverSentryIntegrations", () => {
  it("installs exactly one Fetch integration with the Turso exclusion", () => {
    expect(
      serverSentryIntegrations([Sentry.fetchIntegration(), Sentry.fetchIntegration()]).filter(
        (integration) => integration.name === "Fetch",
      ),
    ).toHaveLength(1);
  });

  it.each([
    ["https://x-y.aws-eu-west-1.turso.io/v2/pipeline", false],
    ["https://api.spotify.com/v1/tracks", true],
    ["https://turso.io.example.org/v2/pipeline", true],
    ["not a URL", true],
  ])("traces %s: %s", (url, expected) => {
    expect(shouldCreateSpanForRequest(url)).toBe(expected);
  });
  it("replaces the default HTTP integration with request-body capture disabled", () => {
    const integrations = serverSentryIntegrations([
      Sentry.httpServerIntegration(),
      { name: "sentinel", setupOnce() {} },
    ]);
    const httpIntegrations = integrations.filter(
      (integration) => integration.name === "HttpServer",
    );

    expect(httpIntegrations).toHaveLength(1);
    expect(httpIntegrations[0]).toMatchObject({ requestOptions: { maxRequestBodySize: "none" } });
    expect(integrations.some((integration) => integration.name === "sentinel")).toBe(true);
  });

  it("redacts stale keyed receipt coordinates from errors and spans", () => {
    const keyedUrl =
      "https://www.fluncle.com/api/v1/admin/operation-receipts/health.snapshot%3Aprivate-key";
    const redactedPath = "/api/v1/admin/operation-receipts/{operationKey}";
    const event = scrubServerSentryEvent({
      request: { url: keyedUrl },
      transaction: `GET ${keyedUrl}`,
      type: undefined,
    });
    const span = scrubServerSentrySpan(
      streamedSpan({
        attributes: {
          "http.route": new URL(keyedUrl).pathname,
          "sentry.segment.name": `GET ${keyedUrl}`,
          "url.full": keyedUrl,
          "url.path": new URL(keyedUrl).pathname,
        },
        name: `GET ${keyedUrl}`,
      }),
    );

    expect(event.request?.url?.endsWith(redactedPath)).toBe(true);
    expect(event.transaction?.endsWith(redactedPath)).toBe(true);
    expect(span.attributes["url.full"]).toBe(`https://www.fluncle.com${redactedPath}`);
    expect(span.attributes["url.path"]).toBe(redactedPath);
    expect(span.attributes["http.route"]).toBe(redactedPath);
    expect(span.attributes["sentry.segment.name"]).toBe(
      `GET https://www.fluncle.com${redactedPath}`,
    );
    expect(span.name).not.toContain("private-key");
  });

  it("redacts every accepted stale key from a segment name and its child spans", () => {
    const legacy =
      "https://www.fluncle.com/api/v1/admin/operation-receipts/health.snapshot%3Aprivate-key";
    const segment = scrubServerSentrySpan(
      streamedSpan({
        attributes: {},
        is_segment: true,
        name: "GET /api/v1/admin/operation-receipts/inspect",
      }),
    );
    const child = scrubServerSentrySpan(
      streamedSpan({ attributes: { "url.full": legacy }, name: "fetch", parent_span_id: "1" }),
    );

    for (const operationKey of ["inspect", "reconcile", "resolve"]) {
      expect(
        scrubLegacyReceiptCoordinate(
          `https://www.fluncle.com/api/v1/admin/operation-receipts/${operationKey}`,
        ),
      ).toBe("https://www.fluncle.com/api/v1/admin/operation-receipts/{operationKey}");
    }
    expect(segment.name).toBe("GET /api/v1/admin/operation-receipts/{operationKey}");
    expect(child.attributes["url.full"]).not.toContain("private-key");
  });
});

const MAGIC_TOKEN = "zzMagicLinkSecretToken0123456789";

function tokenBearingUrl(): string {
  return `https://www.fluncle.com/api/auth/magic-link/verify?token=${MAGIC_TOKEN}&callbackURL=%2Flabel%2Fx%3Ffollow%3D${MAGIC_TOKEN}`;
}

describe("auth tokens never leave the Worker in a Sentry payload", () => {
  it("scrubs the token from the request url, query string, referer, breadcrumbs and transaction", () => {
    const event = scrubServerSentryEvent({
      breadcrumbs: [
        { category: "fetch", data: { method: "GET", url: tokenBearingUrl() } },
        { category: "navigation", data: { from: `/follows?token=${MAGIC_TOKEN}`, to: "/" } },
      ],
      request: {
        headers: { referer: `https://www.fluncle.com/reset-password/${MAGIC_TOKEN}` },
        query_string: [
          ["token", MAGIC_TOKEN],
          ["callbackURL", `/account?follow=${MAGIC_TOKEN}`],
        ],
        url: tokenBearingUrl(),
      },
      transaction: `GET ${tokenBearingUrl()}`,
      type: undefined,
    });

    expect(JSON.stringify(event)).not.toContain(MAGIC_TOKEN);
    expect(event.request?.url).toBe(
      "https://www.fluncle.com/api/auth/magic-link/verify?[Filtered]",
    );
  });

  it("scrubs a string query_string too", () => {
    const event = scrubServerSentryEvent({
      request: { query_string: `token=${MAGIC_TOKEN}&unsubscribe=${MAGIC_TOKEN}` },
      type: undefined,
    });

    expect(JSON.stringify(event)).not.toContain(MAGIC_TOKEN);
  });

  it("scrubs streamed child spans and the segment span that names the trace", () => {
    const span = scrubServerSentrySpan(
      streamedSpan({
        attributes: {
          "http.query": `?token=${MAGIC_TOKEN}`,
          "url.full": tokenBearingUrl(),
          "url.query": `token=${MAGIC_TOKEN}`,
        },
        name: `GET ${tokenBearingUrl()}`,
      }),
    );
    const segment = scrubServerSentrySpan(
      streamedSpan({
        attributes: {
          "sentry.segment.name": `GET ${tokenBearingUrl()}`,
          "url.full": tokenBearingUrl(),
        },
        is_segment: true,
        name: `GET ${tokenBearingUrl()}`,
      }),
    );

    expect(JSON.stringify(span)).not.toContain(MAGIC_TOKEN);
    expect(JSON.stringify(segment)).not.toContain(MAGIC_TOKEN);
  });
});

describe("the Worker's Sentry hooks", () => {
  it("scrub every exported payload kind, breadcrumbs included", async () => {
    const { serverSentryScrubHooks } = await import("./sentry-options");

    expect(Object.keys(serverSentryScrubHooks).sort()).toEqual([
      "beforeBreadcrumb",
      "beforeSend",
      "beforeSendSpan",
    ]);
    expect(
      JSON.stringify(
        serverSentryScrubHooks.beforeBreadcrumb({ data: { url: `/x?token=${MAGIC_TOKEN}` } }),
      ),
    ).not.toContain(MAGIC_TOKEN);
  });
});

describe("the Worker scrub sees through encodings", () => {
  it("scrubs encoded names and nested urls in spans and events", () => {
    const secret = "zzWorkerEncodedSecret77";
    const span = scrubServerSentrySpan(
      streamedSpan({
        attributes: {
          "http.query": `?%74oken=${secret}`,
          "url.full": `https://www.fluncle.com/go?next=${encodeURIComponent(encodeURIComponent(`/x?token=${secret}`))}`,
        },
        name: `GET /api/auth/magic-link/verify?%2574oken=${secret}`,
      }),
    );
    const event = scrubServerSentryEvent({
      request: {
        query_string: `%74oken=${secret}`,
        url: `https://www.fluncle.com/follows?t=${secret}`,
      },
      type: undefined,
    });

    expect(JSON.stringify(span)).not.toContain(secret);
    expect(JSON.stringify(event)).not.toContain(secret);
  });
});

describe("database failure grouping", () => {
  function errorEvent(error: Error) {
    const values = [exceptionFromError(() => [], error)];
    if (error.cause instanceof Error) {
      values.unshift(exceptionFromError(() => [], error.cause));
    }
    return { exception: { values }, type: undefined };
  }

  it.each([502, 503, 504, 520, 522, 524, 525, 530])(
    "groups %i gateway failures by status",
    async (status) => {
      const event = scrubServerSentryEvent(errorEvent(await libsqlGatewayError(status)));

      expect(event.fingerprint).toEqual(["libsql-gateway", String(status)]);
      expect(event.tags).toMatchObject({ "fluncle.db_gateway_status": status });
    },
  );

  it("groups a gateway failure whose response carried a text body", async () => {
    const error = await libsqlGatewayError(504, "upstream timeout");
    const event = scrubServerSentryEvent(errorEvent(error));

    expect(event.fingerprint).toEqual(["libsql-gateway", "504"]);
  });

  it.each(libsqlStorageFailures)(
    "groups %s storage failures by code (%s)",
    async (code, message, batch) => {
      const error = await libsqlStatementError(code, message, batch);
      const event = scrubServerSentryEvent(errorEvent(error));

      expect(event.fingerprint).toEqual(["libsql-storage", code]);
      expect(event.tags).toMatchObject({ "fluncle.db_storage_code": code });
    },
  );

  it("keeps default grouping for unrelated errors", async () => {
    for (const error of [
      await libsqlGatewayError(400),
      await libsqlGatewayError(500),
      await libsqlStatementError("SQLITE_UNKNOWN", "unclassified database error"),
      new Error("SQLITE_IOERR: disk I/O error"),
    ]) {
      expect(scrubServerSentryEvent(errorEvent(error)).fingerprint).toBeUndefined();
    }
  });
});
