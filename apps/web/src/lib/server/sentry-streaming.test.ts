import * as Sentry from "@sentry/cloudflare";
import { createTransport } from "@sentry/core";
import { describe, expect, it, vi } from "vitest";
import { SENTRY_V10_COLLECTION_OPTIONS } from "../sentry-collection";
import { ADMIN_TRACE_RATE } from "../sentry-sampling";
import {
  serverSentryIntegrations,
  serverSentryScrubHooks,
  serverTracesSampler,
} from "./sentry-options";

const MAGIC_TOKEN = "zzStreamedSpanToken0123456789";
const RECEIPT_KEY = "catalog.reindex%3Aprivate-key";
const CLIENT_IP = "203.0.113.9";
const SESSION_COOKIE = "zzSessionCookieValue42";

type EnvelopeItem = { header: { type: string }; payload: Record<string, unknown> };

function envelopeItems(body: string): EnvelopeItem[] {
  const [, ...lines] = body.split("\n").filter((line) => line.length > 0);
  const items: EnvelopeItem[] = [];

  for (let index = 0; index + 1 < lines.length; index += 2) {
    items.push({
      header: JSON.parse(lines[index] ?? ""),
      payload: JSON.parse(lines[index + 1] ?? ""),
    });
  }

  return items;
}

type StreamedSpanPayload = {
  attributes: Record<string, { value: unknown }>;
  is_segment: boolean;
  name: string;
};

const receiptLookupWorker: ExportedHandler = {
  async fetch() {
    Sentry.captureException(new Error("receipt lookup failed"));
    await Sentry.startSpan(
      { name: `GET /api/v1/admin/operation-receipts/${RECEIPT_KEY}?token=${MAGIC_TOKEN}` },
      async () => undefined,
    );
    return new Response("ok");
  },
};

async function serveThroughWorkerSentry() {
  const bodies: string[] = [];
  const sampledRates: number[] = [];
  const handler = Sentry.withSentry(
    () => ({
      ...serverSentryScrubHooks,
      ...SENTRY_V10_COLLECTION_OPTIONS,
      dsn: "https://public@o1.ingest.sentry.io/1",
      environment: "unlabelled",
      integrations: serverSentryIntegrations,
      release: "streamed-span-test",
      tracesSampler: (context) => {
        sampledRates.push(serverTracesSampler(context));
        return 1;
      },
      transport: (options) =>
        createTransport(options, async (request) => {
          bodies.push(
            typeof request.body === "string"
              ? request.body
              : new TextDecoder().decode(request.body),
          );
          return { statusCode: 200 };
        }),
    }),
    receiptLookupWorker,
  );
  const pending: Promise<unknown>[] = [];
  const response = await handler.fetch?.(
    new Request(
      `https://www.fluncle.com/api/v1/admin/operation-receipts/${RECEIPT_KEY}?token=${MAGIC_TOKEN}`,
      {
        headers: {
          cookie: `session=${SESSION_COOKIE}`,
          "user-agent": "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
          "x-forwarded-for": CLIENT_IP,
        },
      },
    ) as never,
    {} as never,
    {
      passThroughOnException() {},
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
    } as never,
  );

  await response?.text();
  await vi.waitFor(
    async () => {
      await Promise.all(pending);
      await Sentry.flush(100);
      expect(bodies.some((body) => body.includes('"type":"span"'))).toBe(true);
    },
    { interval: 50, timeout: 3000 },
  );

  const items = bodies.flatMap(envelopeItems);
  const spans = items
    .filter((item) => item.header.type === "span")
    .flatMap((item) => item.payload["items"] as StreamedSpanPayload[]);
  const errors = items.filter((item) => item.header.type === "event").map((item) => item.payload);

  return { bodies, errors, sampledRates, spans };
}

describe("the Worker's streamed spans", () => {
  it("leave the Worker scrubbed, labelled and limited to what Sentry 10 collected", async () => {
    const { bodies, errors, sampledRates, spans } = await serveThroughWorkerSentry();
    const segment = spans.find((span) => span.is_segment);
    const everything = bodies.join("\n");

    expect(sampledRates).toEqual([ADMIN_TRACE_RATE]);
    expect(spans.length).toBeGreaterThanOrEqual(2);
    expect(errors).toHaveLength(1);
    expect(segment?.attributes["sentry.environment"]?.value).toBe("production");
    expect(segment?.attributes["http.request.header.x-forwarded-for"]?.value).toEqual([
      "[Filtered]",
    ]);
    expect(segment?.attributes["url.path"]?.value).toBe(
      "/api/v1/admin/operation-receipts/{operationKey}",
    );
    for (const leaked of [MAGIC_TOKEN, "private-key", CLIENT_IP, SESSION_COOKIE]) {
      expect(everything).not.toContain(leaked);
    }
    for (const span of spans) {
      expect(span.attributes).not.toHaveProperty("client.address");
      expect(span.attributes).not.toHaveProperty("http.request.header.cookie");
    }
    expect(errors[0]?.["request"]).not.toHaveProperty("cookies");
    expect(errors[0]?.["user"]).toBeUndefined();
  });
});
