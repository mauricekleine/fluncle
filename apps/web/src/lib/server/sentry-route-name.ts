import { contract } from "@fluncle/contracts/orpc";
import { getActiveSpan, getRootSpan, spanToJSON, updateSpanName } from "@sentry/core";
// oxlint-disable-next-line import/default
import routeTreeSource from "../../routeTree.gen.ts?raw";
import { subdomainSurfaceRoute } from "../../router-rewrite";

const ORPC_PREFIX = "/api/v1";
const SEGMENT_NAME_SOURCE = "sentry.segment.name.source";

type Segment = { kind: "param" } | { kind: "splat" } | { kind: "static"; value: string };

type RoutePattern = { route: string; segments: readonly Segment[] };

const SEGMENT_RANK = { param: 1, splat: -1, static: 2 } as const;

function parseSegment(part: string): Segment {
  if (part === "$") {
    return { kind: "splat" };
  }
  if (part.startsWith("$") || (part.startsWith("{") && part.endsWith("}"))) {
    return { kind: "param" };
  }
  return { kind: "static", value: part.toLowerCase() };
}

export function routePattern(path: string): RoutePattern {
  const parts = path.split("/").filter(Boolean);
  const segments = parts.map(parseSegment);
  const labels = parts.map((part, index) => (segments[index]?.kind === "static" ? part : "*"));

  return { route: `/${labels.join("/")}`, segments };
}

function matchRank(segments: readonly Segment[], parts: readonly string[]): number[] | undefined {
  const rank: number[] = [];

  for (const [index, segment] of segments.entries()) {
    if (segment.kind === "splat") {
      rank.push(SEGMENT_RANK.splat);
      return rank;
    }
    const part = parts[index];
    if (part === undefined || (segment.kind === "static" && part !== segment.value)) {
      return undefined;
    }
    rank.push(SEGMENT_RANK[segment.kind]);
  }

  return segments.length === parts.length ? rank : undefined;
}

function outranks(candidate: readonly number[], best: readonly number[]): boolean {
  for (let index = 0; index < Math.max(candidate.length, best.length); index += 1) {
    const difference = (candidate[index] ?? 0) - (best[index] ?? 0);
    if (difference !== 0) {
      return difference > 0;
    }
  }
  return false;
}

export function matchRoute(
  pathname: string,
  patterns: readonly RoutePattern[],
): string | undefined {
  const parts = pathname.toLowerCase().split("/").filter(Boolean);
  let best: { rank: number[]; route: string } | undefined;

  for (const pattern of patterns) {
    const rank = matchRank(pattern.segments, parts);
    if (rank && (!best || outranks(rank, best.rank))) {
      best = { rank, route: pattern.route };
    }
  }

  return best?.route;
}

export function pageRoutePaths(source: string): string[] {
  const block = /export interface FileRoutesByFullPath \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";

  return [...block.matchAll(/^\s*'([^']+)':/gm)].flatMap((match) => (match[1] ? [match[1]] : []));
}

export function orpcRoutePaths(operations: Record<string, unknown>): string[] {
  return Object.values(operations).flatMap((operation) => {
    const path = (operation as { "~orpc"?: { route?: { path?: unknown } } })["~orpc"]?.route?.path;
    return typeof path === "string" ? [`${ORPC_PREFIX}${path}`] : [];
  });
}

let workerRoutes: { orpc: RoutePattern[]; pages: RoutePattern[] } | undefined;

function loadWorkerRoutes() {
  workerRoutes ??= {
    orpc: orpcRoutePaths(contract).map(routePattern),
    pages: pageRoutePaths(routeTreeSource).map(routePattern),
  };
  return workerRoutes;
}

export function workerRequestRoute(request: Request): string | undefined {
  const url = new URL(request.url);
  const routes = loadWorkerRoutes();
  const pathname =
    url.pathname === "/" ? (subdomainSurfaceRoute(url.hostname) ?? url.pathname) : url.pathname;
  const orpcRoute = pathname.startsWith(`${ORPC_PREFIX}/`)
    ? matchRoute(pathname, routes.orpc)
    : undefined;

  return orpcRoute ?? matchRoute(pathname, routes.pages);
}

export function nameRequestSegment(method: string, route: string | undefined): void {
  const activeSpan = getActiveSpan();
  if (!route || !activeSpan) {
    return;
  }
  const rootSpan = getRootSpan(activeSpan);
  if (spanToJSON(rootSpan).attributes?.["sentry.op"] !== "http.server") {
    return;
  }
  updateSpanName(rootSpan, `${method} ${route}`);
  rootSpan.setAttribute("http.route", route);
  rootSpan.setAttribute(SEGMENT_NAME_SOURCE, "route");
}
