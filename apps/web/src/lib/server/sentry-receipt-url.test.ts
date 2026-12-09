import { type ErrorEvent, type StreamedSpanJSON } from "@sentry/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { SENSITIVE_URL_PARAMS, scrubSensitiveText } from "../sentry-scrub";
import { scrubServerSentryEvent, scrubServerSentrySpan } from "./sentry-options";

const ORIGIN = "https://www.fluncle.com";
const RECEIPTS = "/api/v1/admin/operation-receipts";
const KEY = "catalog.reindex%3Aprivate-key";

function scrubbedEventUrl(url: string): string | undefined {
  const event: ErrorEvent = { request: { url }, type: undefined };

  return scrubServerSentryEvent(event).request?.url;
}

function scrubbedSpanUrl(url: string): unknown {
  const span: StreamedSpanJSON = {
    attributes: { "url.full": url },
    is_segment: true,
    name: "GET",
    span_id: "1",
    start_timestamp: 1,
    status: "ok",
    trace_id: "1",
  };

  return scrubServerSentrySpan(span).attributes["url.full"];
}

const RECEIPT_URLS: [string, string, string][] = [
  ["no query", `${ORIGIN}${RECEIPTS}/${KEY}`, `${ORIGIN}${RECEIPTS}/{operationKey}`],
  [
    "a single token parameter",
    `${ORIGIN}${RECEIPTS}/${KEY}?token=zzSecretToken`,
    `${ORIGIN}${RECEIPTS}/{operationKey}?token=[Filtered]`,
  ],
  [
    "a token Sentry already filtered",
    `${ORIGIN}${RECEIPTS}/${KEY}?token=[Filtered]`,
    `${ORIGIN}${RECEIPTS}/{operationKey}?token=[Filtered]`,
  ],
  [
    "sensitive and harmless parameters mixed",
    `${ORIGIN}${RECEIPTS}/${KEY}?q=drum&token=zzSecretToken&page=2&state=zzSecretState`,
    `${ORIGIN}${RECEIPTS}/{operationKey}?q=drum&token=[Filtered]&page=2&state=[Filtered]`,
  ],
  [
    "a fragment",
    `${ORIGIN}${RECEIPTS}/${KEY}?page=2#details`,
    `${ORIGIN}${RECEIPTS}/{operationKey}?page=2#details`,
  ],
  [
    "a fragment carrying a token",
    `${ORIGIN}${RECEIPTS}/${KEY}#token=zzSecretToken`,
    `${ORIGIN}${RECEIPTS}/{operationKey}#token=[Filtered]`,
  ],
  [
    "an encoded value and parameter name",
    `${ORIGIN}${RECEIPTS}/${KEY}?%74oken=zz%53ecret%20Token&q=a%20b`,
    `${ORIGIN}${RECEIPTS}/{operationKey}?token=[Filtered]&q=a b`,
  ],
];

describe("receipt URLs in Worker Sentry payloads", () => {
  it.each(RECEIPT_URLS)("scrub %s in error events and spans", (_case, url, expected) => {
    expect(scrubbedEventUrl(url)).toBe(expected);
    expect(scrubbedSpanUrl(url)).toBe(expected);
  });

  it("keep a placeholder URL unchanged when scrubbed again", () => {
    for (const [, , expected] of RECEIPT_URLS) {
      expect(scrubSensitiveText(expected)).toBe(expected);
    }
  });

  it("redact a receipt key nested in another parameter", () => {
    const nested = `${ORIGIN}/admin?next=${encodeURIComponent(`${RECEIPTS}/${KEY}?token=zzSecretToken`)}`;

    expect(scrubSensitiveText(nested)).not.toContain("private-key");
    expect(scrubSensitiveText(nested)).not.toContain("zzSecretToken");
  });
});

const word = fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/);

function percentEncodeAll(value: string): string {
  return value
    .split("")
    .map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`)
    .join("");
}

const receiptUrl = fc
  .record({
    encodeSecrets: fc.boolean(),
    fragment: fc.option(word, { nil: undefined }),
    harmless: fc.array(fc.tuple(word, word), { maxLength: 3 }),
    key: fc.stringMatching(/^[a-z]{2,8}\.[a-z]{2,8}$/),
    secrets: fc.array(fc.constantFrom(...SENSITIVE_URL_PARAMS), { maxLength: 3 }),
  })
  .map(({ encodeSecrets, fragment, harmless, key, secrets }) => {
    const secretValues = secrets.map((_name, index) => `zzLeak${index}Q${key.length}`);
    const params = [
      ...harmless.map(([name, value]) => `h${name}=v${value}`),
      ...secrets.map((name, index) => {
        const value = secretValues[index] ?? "";
        return `${name}=${encodeSecrets ? percentEncodeAll(value) : value}`;
      }),
    ];
    const receiptKey = `zzKey${key}%3Aprivate`;
    const query = params.length > 0 ? `?${params.join("&")}` : "";
    const url = `${ORIGIN}${RECEIPTS}/${receiptKey}${query}${fragment ? `#${fragment}` : ""}`;

    return { fragment, harmless, params, receiptKey, secretValues, url };
  });

describe("receipt URL scrubbing for any query", () => {
  it("never leaks a token or receipt key and keeps the rest readable", () => {
    fc.assert(
      fc.property(receiptUrl, ({ fragment, harmless, params, receiptKey, secretValues, url }) => {
        for (const scrubbed of [scrubbedEventUrl(url), scrubbedSpanUrl(url)]) {
          const text = String(scrubbed);

          expect(text.startsWith(`${ORIGIN}${RECEIPTS}/{operationKey}`)).toBe(true);
          expect(text).not.toContain(receiptKey);
          expect(text).not.toContain("private");
          for (const secret of secretValues) {
            expect(text).not.toContain(secret);
          }
          for (const [name, value] of harmless) {
            expect(text).toContain(`h${name}=v${value}`);
          }
          expect(text.includes("?")).toBe(params.length > 0);
          expect(text.split("{operationKey}")).toHaveLength(2);
          if (fragment) {
            expect(text.endsWith(`#${fragment}`)).toBe(true);
          }
        }
      }),
      { numRuns: 300 },
    );
  });
});
