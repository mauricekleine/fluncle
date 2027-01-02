import * as Sentry from "@sentry/cloudflare";
import {
  type ErrorEvent,
  type Integration,
  type SamplingContext,
  type StreamedSpanJSON,
} from "@sentry/core";
import {
  ADMIN_TRACE_RATE,
  isAutomatedUserAgent,
  sentryEnvironmentForHost,
  TRACE_RATE_ALWAYS,
  TRACE_RATE_BASELINE,
  TRACE_RATE_NONE,
} from "../sentry-sampling";
import { redactPathSecrets, scrubSensitiveValue } from "../sentry-scrub";
import { TRANSIENT_GATEWAY_STATUSES } from "./db";
import { libsqlStorageFailureCode } from "./libsql-storage-failure";

const HIGH_VALUE_TRACE_MATCHERS = ["recommend", "search", "frontier"];
const NOISE_TRACE_MATCHERS = [
  "/status",
  "/health",
  "/robots",
  "/sitemap",
  "/llms.txt",
  "/.well-known",
  "/og/",
  "/mixtape-cover",
  "/preview/",
  "/favicon",
  "/assets/",
  "/artwork/",
  "/cdn-cgi",
];

function sampledRequestTarget(context: SamplingContext): string {
  const path = context.attributes?.["url.path"];

  return (typeof path === "string" ? path : context.name).toLowerCase();
}

export function serverTracesSampler(context: SamplingContext): number {
  const name = sampledRequestTarget(context);
  if (NOISE_TRACE_MATCHERS.some((matcher) => name.includes(matcher))) {
    return TRACE_RATE_NONE;
  }

  const host =
    context.attributes?.["server.address"] ??
    context.attributes?.["url.full"] ??
    context.normalizedRequest?.url;
  if (typeof host !== "string" || sentryEnvironmentForHost(host) !== "production") {
    return TRACE_RATE_NONE;
  }
  if (name.includes("/api/v1/admin/database-admission")) {
    return TRACE_RATE_NONE;
  }
  if (name.includes("/api/v1/admin/")) {
    return ADMIN_TRACE_RATE;
  }
  const userAgent = context.attributes?.["user_agent.original"];
  if (isAutomatedUserAgent(typeof userAgent === "string" ? userAgent : undefined)) {
    return TRACE_RATE_NONE;
  }
  if (typeof context.parentSampled === "boolean") {
    return context.parentSampled ? TRACE_RATE_ALWAYS : TRACE_RATE_NONE;
  }
  if (HIGH_VALUE_TRACE_MATCHERS.some((matcher) => name.includes(matcher))) {
    return TRACE_RATE_ALWAYS;
  }
  return TRACE_RATE_BASELINE;
}

export function shouldCreateSpanForRequest(url: string): boolean {
  try {
    return !new URL(url).hostname.endsWith(".turso.io");
  } catch {
    return true;
  }
}

export function scrubLegacyReceiptCoordinate(value: string): string {
  return redactPathSecrets(value);
}

function scrubEventCoordinates<
  T extends { environment?: string; request?: { url?: string }; transaction?: string },
>(event: T): T {
  if (typeof event.request?.url === "string") {
    event.environment = sentryEnvironmentForHost(event.request.url);
    event.request.url = scrubLegacyReceiptCoordinate(event.request.url);
  }
  if (typeof event.transaction === "string") {
    event.transaction = scrubLegacyReceiptCoordinate(event.transaction);
  }

  return event;
}

const LIBSQL_GATEWAY_MESSAGE = /^SERVER_ERROR: Server returned HTTP status (\d{3})(?::|$)/;

function isLibsqlException(type: string | undefined): boolean {
  return type === "LibsqlError" || type === "LibsqlBatchError";
}

function groupDatabaseStorageFailure(event: ErrorEvent): boolean {
  for (const exception of event.exception?.values ?? []) {
    if (!isLibsqlException(exception.type) || exception.value === undefined) {
      continue;
    }
    const separator = exception.value.indexOf(":");
    if (separator === -1) {
      continue;
    }
    const code = libsqlStorageFailureCode(exception.value.slice(0, separator), exception.value);
    if (code !== undefined) {
      event.fingerprint = ["libsql-storage", code];
      event.tags = { ...event.tags, "fluncle.db_storage_code": code };
      return true;
    }
  }
  return false;
}

export function databaseGatewayStatus(event: ErrorEvent): number | undefined {
  for (const exception of event.exception?.values ?? []) {
    const status = Number(LIBSQL_GATEWAY_MESSAGE.exec(exception.value ?? "")?.[1]);
    if (isLibsqlException(exception.type) && TRANSIENT_GATEWAY_STATUSES.has(status)) {
      return status;
    }
  }
  return undefined;
}

export function groupDatabaseGatewayFailure(event: ErrorEvent): ErrorEvent {
  const status = databaseGatewayStatus(event);
  if (status !== undefined) {
    event.fingerprint = ["libsql-gateway", String(status)];
    event.tags = { ...event.tags, "fluncle.db_gateway_status": status };
  }
  return event;
}

export function scrubServerSentryEvent(event: ErrorEvent): ErrorEvent {
  scrubEventCoordinates(event);
  if (!groupDatabaseStorageFailure(event)) {
    groupDatabaseGatewayFailure(event);
  }
  return scrubSensitiveValue(event);
}

export function scrubServerSentryBreadcrumb<T>(breadcrumb: T): T {
  return scrubSensitiveValue(breadcrumb);
}

const SPAN_COORDINATE_ATTRIBUTES = ["url.full", "url.path", "http.route", "sentry.segment.name"];

function labelSegmentEnvironment(span: StreamedSpanJSON): void {
  const requestUrl = span.attributes["url.full"] ?? span.attributes["server.address"];
  if (span.is_segment && typeof requestUrl === "string") {
    span.attributes["sentry.environment"] = sentryEnvironmentForHost(requestUrl);
  }
}

export function scrubServerSentrySpan(span: StreamedSpanJSON): StreamedSpanJSON {
  labelSegmentEnvironment(span);
  span.name = scrubLegacyReceiptCoordinate(span.name);
  for (const attribute of SPAN_COORDINATE_ATTRIBUTES) {
    const value = span.attributes[attribute];
    if (typeof value === "string") {
      span.attributes[attribute] = scrubLegacyReceiptCoordinate(value);
    }
  }

  return scrubSensitiveValue(span);
}

export function serverSentryIntegrations(defaultIntegrations: Integration[]): Integration[] {
  const metadataOnlyHttp = Sentry.httpServerIntegration({ maxRequestBodySize: "none" });
  const fetch = Sentry.fetchIntegration({ shouldCreateSpanForRequest });

  return [
    ...defaultIntegrations.filter(
      (integration) =>
        integration.name !== metadataOnlyHttp.name && integration.name !== fetch.name,
    ),
    fetch,
    metadataOnlyHttp,
  ];
}

export const serverSentryScrubHooks = {
  beforeBreadcrumb: scrubServerSentryBreadcrumb,
  beforeSend: scrubServerSentryEvent,
  beforeSendSpan: scrubServerSentrySpan,
};
