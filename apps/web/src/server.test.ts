import { readFileSync } from "node:fs";
import { decode, encode } from "jpeg-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env, takeWaitUntilPromises } from "./test/cloudflare-workers-stub";
import { enterDatabaseRequestOperation } from "./lib/server/database-request-scope";
import { noteTransientDatabaseFailure } from "./lib/server/db";
import { BROWSER_SENTRY_DSN, SENTRY_TUNNEL_PATH } from "./lib/sentry-config";
import {
  CONTENT_POLICY,
  CONTENT_POLICY_WITH_REPORTING,
  REPORTING_ENDPOINTS_VALUE,
} from "./lib/server/security-headers";

const hoisted = vi.hoisted(() => {
  const makeRouterResponse = () =>
    new Response("router-sentinel", { headers: { "content-type": "text/html" }, status: 200 });

  return {
    getDb: vi.fn(() => {
      throw new Error("Unexpected database access");
    }),
    handleAgentDiscovery: vi.fn(
      async (_request: Request): Promise<Response | undefined> => undefined,
    ),
    handleMcp: vi.fn(async (_request: Request): Promise<Response | undefined> => undefined),
    makeRouterResponse,
    routerFetch: vi.fn(async (_request: Request) => makeRouterResponse()),
    sentryFetch: vi.fn(),
  };
});

vi.mock("@sentry/cloudflare", () => ({
  withSentry: (_options: unknown, handler: { fetch: (request: Request) => Promise<Response> }) => ({
    ...handler,
    fetch: hoisted.sentryFetch.mockImplementation((request: Request) => handler.fetch(request)),
  }),
}));

vi.mock("@tanstack/react-start/server-entry", () => ({
  createServerEntry: (options: { fetch: (request: Request) => Promise<Response> }) => ({
    fetch: (request: Request) => options.fetch(request),
  }),
  default: { fetch: hoisted.routerFetch },
}));

vi.mock("./lib/server/mcp", () => ({
  handleMcp: hoisted.handleMcp,

  mcpToolNames: [],
}));

vi.mock("./lib/server/agent-discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/server/agent-discovery")>();

  return {
    ...actual,

    appendOnionLocation: (response: Response) => response,
    handleAgentDiscovery: hoisted.handleAgentDiscovery,
  };
});

vi.mock("./lib/server/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/server/db")>()),
  getDb: hoisted.getDb,
}));

const worker = (await import("./server")).default as unknown as {
  fetch: (request: Request) => Promise<Response>;
};

function dispatch(
  url: string,
  headers: Record<string, string> = {},
  method: "GET" | "HEAD" = "GET",
): Promise<Response> {
  return worker.fetch(new Request(url, { headers, method }));
}

beforeEach(() => {
  void takeWaitUntilPromises();
  hoisted.handleMcp.mockReset();
  hoisted.handleMcp.mockResolvedValue(undefined);
  hoisted.handleAgentDiscovery.mockReset();
  hoisted.handleAgentDiscovery.mockResolvedValue(undefined);
  hoisted.routerFetch.mockReset();
  hoisted.routerFetch.mockImplementation(async () => hoisted.makeRouterResponse());
  hoisted.sentryFetch.mockClear();
  hoisted.getDb.mockClear();
});

describe("server.ts dispatch spine", () => {
  it.each([
    "https://www.fluncle.com",
    "https://status.fluncle.com",
    "https://radio.fluncle.com",
    "https://galaxy.fluncle.com",
    "http://mirror.onion",
  ])("relays browser envelopes on %s outside Sentry and dispatch", async (origin) => {
    const upstreamFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("ingested"));

    try {
      const response = await worker.fetch(
        new Request(`${origin}${SENTRY_TUNNEL_PATH}`, {
          body: `${JSON.stringify({ dsn: BROWSER_SENTRY_DSN })}\n{}\n{}`,
          method: "POST",
        }),
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ingested");
      expect(upstreamFetch).toHaveBeenCalledTimes(1);
      expect(hoisted.sentryFetch).not.toHaveBeenCalled();
      expect(hoisted.handleMcp).not.toHaveBeenCalled();
      expect(hoisted.handleAgentDiscovery).not.toHaveBeenCalled();
      expect(hoisted.routerFetch).not.toHaveBeenCalled();
      expect(takeWaitUntilPromises()).toHaveLength(0);
    } finally {
      upstreamFetch.mockRestore();
    }
  });

  it("keeps oRPC, MCP and discovery ahead of surface redirects and wraps every HTML result", async () => {
    const api = await dispatch("https://radio.fluncle.com/api/v1/search?q=a");
    expect(api.status).toBe(400);
    expect(api.headers.get("location")).toBeNull();
    hoisted.handleMcp.mockResolvedValueOnce(new Response("mcp"));
    expect(await (await dispatch("https://galaxy.fluncle.com/mcp")).text()).toBe("mcp");
    hoisted.handleAgentDiscovery.mockResolvedValueOnce(
      new Response("discovery", { headers: { "content-type": "text/html" } }),
    );
    const discovery = await dispatch("https://status.fluncle.com/.well-known/test");
    expect(discovery.headers.get("x-robots-tag")).toBe("noindex");
    expect(await discovery.text()).toBe("discovery");
    expect(hoisted.routerFetch).not.toHaveBeenCalled();
  });

  it("keeps the handler promise alive so disconnects cannot strand database leases", async () => {
    const response = await dispatch("https://www.fluncle.com/api/v1/search?q=a");
    const [handlerTask, ...otherTasks] = takeWaitUntilPromises();

    expect(otherTasks).toHaveLength(0);
    expect(handlerTask).toBeDefined();
    await expect(handlerTask).resolves.toBe(response);
  });

  it("serves an /api contract path from the REAL handleOrpc — the router never sees it", async () => {
    const response = await dispatch("https://www.fluncle.com/api/v1/search?q=a");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      code: "invalid_query",
      message: "Search query must be at least 2 characters",
      ok: false,
    });

    expect(hoisted.handleMcp).not.toHaveBeenCalled();
    expect(hoisted.handleAgentDiscovery).not.toHaveBeenCalled();
    expect(hoisted.routerFetch).not.toHaveBeenCalled();
  });

  it("routes an MCP request to handleMcp (mounted after oRPC, before discovery + router)", async () => {
    const mcpResponse = new Response("mcp", { status: 200 });
    hoisted.handleMcp.mockResolvedValueOnce(mcpResponse);

    const response = await dispatch("https://www.fluncle.com/mcp");

    expect(response).toBe(mcpResponse);
    expect(hoisted.handleMcp).toHaveBeenCalledTimes(1);
    expect(hoisted.handleAgentDiscovery).not.toHaveBeenCalled();
    expect(hoisted.routerFetch).not.toHaveBeenCalled();
  });

  it("routes an agent-discovery request to handleAgentDiscovery (after MCP, before the router)", async () => {
    const discoveryResponse = new Response("discovery", { status: 200 });
    hoisted.handleAgentDiscovery.mockResolvedValueOnce(discoveryResponse);

    const response = await dispatch("https://www.fluncle.com/.well-known/some-agent-doc");

    expect(response).toBe(discoveryResponse);
    expect(hoisted.handleMcp).toHaveBeenCalledTimes(1);
    expect(hoisted.handleAgentDiscovery).toHaveBeenCalledTimes(1);
    expect(hoisted.routerFetch).not.toHaveBeenCalled();
  });

  it("falls a non-contract path through to the TanStack router when every earlier stage passes", async () => {
    const response = await dispatch("https://www.fluncle.com/", { accept: "text/html" });

    expect(hoisted.sentryFetch).toHaveBeenCalledTimes(1);
    expect(hoisted.handleMcp).toHaveBeenCalledTimes(1);
    expect(hoisted.handleAgentDiscovery).toHaveBeenCalledTimes(1);
    expect(hoisted.routerFetch).toHaveBeenCalledTimes(1);
    expect(await response.text()).toBe("router-sentinel");
  });

  it("answers a crawler's /track/null and /log/null with 410 Gone without rendering", async () => {
    for (const path of ["/track/null", "/log/null", "/track/null/"]) {
      const response = await dispatch(`https://status.fluncle.com${path}`, {
        accept: "image/avif,image/webp,*/*;q=0.8",
      });

      expect(response.status, path).toBe(410);
      expect(response.headers.get("cache-control"), path).toBe("public, max-age=86400");
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
    }

    expect(hoisted.routerFetch).not.toHaveBeenCalled();
  });

  it("still renders entity pages whose real slug is null", async () => {
    for (const path of ["/album/null", "/artist/null", "/label/null", "/track/nullify"]) {
      const response = await dispatch(`https://www.fluncle.com${path}`, { accept: "text/html" });

      expect(response.status, path).toBe(200);
    }
  });

  it("answers 406 (not the router's 500) when a public page is asked for in a shape it cannot take", async () => {
    for (const path of ["/log/abc123", "/track/mb_abc", "/artist/netsky", "/tracks", "/"]) {
      const response = await dispatch(`https://www.fluncle.com${path}`, {
        accept: "application/json",
      });

      expect(response.status, path).toBe(406);
      expect(response.headers.get("vary"), path).toBe("Accept");
      expect((await response.json()) as { code: string }, path).toMatchObject({
        code: "not_acceptable",
        ok: false,
      });
    }

    expect(hoisted.routerFetch).not.toHaveBeenCalled();
  });

  it("negotiates entity details after permanently normalizing trailing slashes", async () => {
    const entities = [
      ["artist", "sub-focus"],
      ["album", "all-that-jazz"],
      ["label", "hospital-records"],
      ["track", "mb_2b1c4d5e"],
    ] as const;

    for (const [kind, slug] of entities) {
      for (const method of ["GET", "HEAD"] as const) {
        const trailing = await dispatch(
          `https://www.fluncle.com/${kind}/${slug}/`,
          { accept: "application/json" },
          method,
        );

        expect(trailing.status, `${method} /${kind}/${slug}/`).toBe(308);
        expect(trailing.headers.get("location")).toBe(`https://www.fluncle.com/${kind}/${slug}`);

        const canonical = await dispatch(
          `https://www.fluncle.com/${kind}/${slug}`,
          { accept: "application/json" },
          method,
        );

        expect(canonical.status, `${method} /${kind}/${slug}`).toBe(406);
        expect(canonical.headers.get("vary"), `${method} /${kind}/${slug}`).toBe("Accept");
      }
    }

    expect(hoisted.routerFetch).not.toHaveBeenCalled();
  });

  it("still renders a public page for every Accept that admits HTML — including none at all", async () => {
    for (const accept of [
      undefined,
      "*/*",
      "text/*",
      "text/html;q=0.9, application/json",
      "application/json, */*;q=0.1",
    ]) {
      hoisted.routerFetch.mockClear();

      const response = await dispatch(
        "https://www.fluncle.com/log/abc123",
        accept === undefined ? {} : { accept },
      );

      expect(response.status, String(accept)).toBe(200);
      expect(await response.text(), String(accept)).toBe("router-sentinel");
      expect(hoisted.routerFetch, String(accept)).toHaveBeenCalledTimes(1);
    }
  });

  it("never negotiates a non-page path: the API, a feed, and a server function flow on untouched", async () => {
    for (const path of ["/rss.xml", "/_serverFn/abc", "/api/preview/x"]) {
      hoisted.routerFetch.mockClear();

      const response = await dispatch(`https://www.fluncle.com${path}`, {
        accept: "application/json",
      });

      expect(response.status, path).not.toBe(406);
      expect(hoisted.routerFetch, path).toHaveBeenCalledTimes(1);
    }
  });

  it("takes the edge-cache branch for a cacheable /log GET and still lands on the router (no oRPC/MCP capture)", async () => {
    const response = await dispatch("https://www.fluncle.com/log/abc123", { accept: "text/html" });

    expect(hoisted.routerFetch).toHaveBeenCalledTimes(1);
    expect(hoisted.handleAgentDiscovery).toHaveBeenCalledTimes(1);

    expect(await response.text()).toBe("router-sentinel");
  });
});

describe("server.ts shared-cache isolation", () => {
  let entries: Map<string, Response>;
  let previousCaches: unknown;

  beforeEach(() => {
    entries = new Map<string, Response>();
    const globals = globalThis as { caches?: unknown };
    previousCaches = globals.caches;
    globals.caches = {
      default: {
        delete: async (key: Request) => entries.delete(key.url),
        match: async (key: Request) => entries.get(key.url)?.clone(),
        put: async (key: Request, response: Response) => {
          entries.set(key.url, response);
        },
      },
    };
  });

  afterEach(() => {
    (globalThis as { caches?: unknown }).caches = previousCaches;
  });

  async function dispatchAndSettle(
    url: string,
    headers: Record<string, string> = {},
    method: "GET" | "HEAD" = "GET",
  ): Promise<Response> {
    const response = await dispatch(url, headers, method);
    await Promise.all(takeWaitUntilPromises());

    return response;
  }

  describe("owned artwork", () => {
    const get = vi.fn();
    const url = "https://www.fluncle.com/artwork/128/albums/cover.jpg?v=1";

    beforeEach(() => {
      get.mockReset();
      Object.assign(env, { VIDEOS: { get } });
    });

    afterEach(() => {
      Reflect.deleteProperty(env, "VIDEOS");
    });

    it("resizes once, serves a warm HEAD and GET, then reads a replaced master", async () => {
      const first = readFileSync(new URL("../public/fluncle-small.jpg", import.meta.url));
      const replacement = encode({
        data: Buffer.alloc(512 * 256 * 4),
        height: 256,
        width: 512,
      }).data;
      for (const data of [first, replacement]) {
        get.mockResolvedValueOnce({
          arrayBuffer: async () => new Uint8Array(data).buffer,
          size: data.length,
        });
      }

      const cold = await dispatchAndSettle(url);
      expect(cold.status).toBe(200);
      expect(cold.headers.get("content-type")).toBe("image/jpeg");
      expect(cold.headers.get("x-edge-cache")).toBe("miss");
      const bytes = await cold.arrayBuffer();
      expect(bytes.byteLength).toBeLessThan(first.length);
      expect(decode(new Uint8Array(bytes))).toMatchObject({ height: 128, width: 128 });
      expect(get).toHaveBeenCalledWith("albums/cover.jpg");

      const head = await dispatchAndSettle(url, {}, "HEAD");
      expect(head.headers.get("x-edge-cache")).toBe("hit");
      expect(head.body).toBeNull();
      expect(await (await dispatchAndSettle(url)).arrayBuffer()).toEqual(bytes);
      expect(get).toHaveBeenCalledTimes(1);

      const next = await dispatchAndSettle(url.replace("v=1", "v=2"));
      expect(decode(new Uint8Array(await next.arrayBuffer()))).toMatchObject({
        height: 64,
        width: 128,
      });
      expect(get).toHaveBeenCalledTimes(2);
      expect(hoisted.getDb).not.toHaveBeenCalled();
      expect(hoisted.routerFetch).not.toHaveBeenCalled();
    });

    it("falls back to the versioned R2 image without caching a failure", async () => {
      get
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ arrayBuffer: async () => new ArrayBuffer(16), size: 16 });
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await dispatchAndSettle(url);
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(
          "https://found.fluncle.com/albums/cover.jpg?v=1",
        );
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
      expect(get).toHaveBeenCalledTimes(2);
      expect(entries.size).toBe(0);
    });

    it.each([
      "500/albums/a.jpg?v=1",
      "64/avatars/user.jpg?v=1",
      "64/labels/x%2Fy.jpg?v=1",
      "64/artists/a.jpg?v=1&width=2",
      "64/https://example.com/a.jpg?v=1",
    ])("rejects %s before storage or routing", async (path) => {
      expect((await dispatchAndSettle(`https://www.fluncle.com/artwork/${path}`)).status).toBe(404);
      expect(get).not.toHaveBeenCalled();
      expect(hoisted.routerFetch).not.toHaveBeenCalled();
    });
  });

  it.each(["GET", "HEAD"] as const)(
    "rewrites a failed public %s render inside the request scope without storing the error",
    async (method) => {
      hoisted.routerFetch.mockImplementation(async () => {
        noteTransientDatabaseFailure();
        return new Response("redacted error", {
          headers: { "content-type": "text/html" },
          status: 500,
        });
      });

      const response = await dispatchAndSettle(
        "https://www.fluncle.com/track/mb_x",
        { accept: "text/html" },
        method,
      );

      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("60");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.text()).toBe("redacted error");
      expect(entries.size).toBe(0);

      hoisted.routerFetch.mockImplementation(
        async () => new Response("unrelated error", { status: 500 }),
      );
      const unrelated = await dispatch("https://www.fluncle.com/track/mb_y", {
        accept: "text/html",
      });
      expect(unrelated.status).toBe(500);
      expect(unrelated.headers.get("Retry-After")).toBeNull();
    },
  );

  it("substitutes an expired page for a transient failure before returning the render", async () => {
    const url = "https://www.fluncle.com/track/mb_x";
    await dispatchAndSettle(url, { accept: "text/html" });
    const stored = entries.get(url);
    if (stored === undefined) {
      throw new Error("public page missing from cache");
    }
    stored.headers.set("x-edge-expires-at", "0");
    hoisted.routerFetch.mockImplementation(async () => {
      noteTransientDatabaseFailure();
      return new Response("redacted error", { status: 500 });
    });

    const response = await dispatchAndSettle(url, { accept: "text/html" });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-edge-cache")).toBe("stale-if-error");
    expect(await response.text()).toBe("router-sentinel");
    expect(entries.get(url)).toBe(stored);
  });

  it("isolates surface-host renders from canonical cache reads and writes", async () => {
    await dispatchAndSettle("https://www.fluncle.com/albums", { accept: "text/html" });
    const canonicalEntries = [...entries.keys()];
    hoisted.routerFetch.mockImplementation(
      async () => new Response("surface document", { headers: { "content-type": "text/html" } }),
    );

    const status = await dispatchAndSettle("https://status.fluncle.com/albums", {
      accept: "text/html",
    });
    expect(status.status).toBe(308);
    expect(status.headers.get("location")).toBe("https://www.fluncle.com/albums");
    expect(status.headers.get("x-edge-cache")).toBeNull();
    await dispatchAndSettle("https://status.fluncle.com/artists", { accept: "text/html" });
    for (const host of ["status", "radio", "galaxy"]) {
      const root = await dispatchAndSettle(`https://${host}.fluncle.com/`, { accept: "text/html" });
      expect(root.headers.get("x-edge-cache")).toBeNull();
      expect(root.headers.get("x-robots-tag")).toBeNull();
    }
    expect([...entries.keys()]).toEqual(canonicalEntries);
    const canonical = await dispatch("https://www.fluncle.com/albums", { accept: "text/html" });
    expect(await canonical.text()).toBe("router-sentinel");
    expect(canonical.headers.get("x-robots-tag")).toBeNull();
    expect(canonical.headers.get("x-edge-cache")).toBe("fresh");
  });

  it("redirects before HTML negotiation or rendering and applies security headers", async () => {
    const response = await dispatch(
      "https://radio.fluncle.com/albums/?page=2",
      { accept: "application/json" },
      "HEAD",
    );
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("https://www.fluncle.com/albums?page=2");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(hoisted.routerFetch).not.toHaveBeenCalled();
    expect(entries.size).toBe(0);
  });

  it("shared-caches a public hub GET under its canonical key", async () => {
    await dispatchAndSettle("https://www.fluncle.com/artists", { accept: "text/html" });

    expect([...entries.keys()]).toEqual(["https://www.fluncle.com/artists"]);
  });

  it.each([undefined, "*/*", "text/*"])(
    "stores and hits public HTML when Accept is %s",
    async (accept) => {
      const headers: Record<string, string> = accept === undefined ? {} : { accept };
      const url = "https://www.fluncle.com/track/mb_abc";
      const miss = await dispatchAndSettle(url, headers);
      const hit = await dispatchAndSettle(url, headers);

      expect(miss.headers.get("x-edge-cache")).toBe("miss");
      expect(hit.headers.get("x-edge-cache")).toBe("fresh");
      for (const response of [miss, hit]) {
        expect(response.headers.get("cache-control")).toBe(
          "public, max-age=0, s-maxage=300, stale-while-revalidate=3600",
        );
        expect(await response.text()).toBe("router-sentinel");
      }
      expect(hoisted.routerFetch).toHaveBeenCalledOnce();
    },
  );

  it("keeps the home discovery links and Accept variance on cold renders and cache hits", async () => {
    const miss = await dispatchAndSettle("https://www.fluncle.com/", { accept: "*/*" });
    const hit = await dispatchAndSettle("https://www.fluncle.com/", { accept: "*/*" });

    expect(miss.headers.get("x-edge-cache")).toBe("miss");
    expect(hit.headers.get("x-edge-cache")).toBe("fresh");
    for (const response of [miss, hit]) {
      expect(response.headers.get("link")).toContain(
        '</.well-known/api-catalog>; rel="api-catalog"',
      );
      expect(response.headers.get("link")).toContain('</api/v1/openapi.json>; rel="service-desc"');
      expect(
        response.headers
          .get("vary")
          ?.split(",")
          .map((value) => value.trim()),
      ).toContain("Accept");
    }
    expect(hit.headers.get("link")).toBe(miss.headers.get("link"));
    expect(hoisted.routerFetch).toHaveBeenCalledOnce();
  });

  it("redirects trailing-slash entity HTML requests without caching them", async () => {
    const entities = [
      ["artist", "sub-focus"],
      ["album", "all-that-jazz"],
      ["label", "hospital-records"],
      ["track", "mb_2b1c4d5e"],
    ] as const;

    for (const [kind, slug] of entities) {
      for (const method of ["GET", "HEAD"] as const) {
        const response = await dispatchAndSettle(
          `https://www.fluncle.com/${kind}/${slug}/`,
          { accept: "text/html" },
          method,
        );

        expect(response.status, `${method} /${kind}/${slug}/`).toBe(308);
        expect(response.headers.get("location"), `${method} /${kind}/${slug}/`).toBe(
          `https://www.fluncle.com/${kind}/${slug}`,
        );
      }
    }

    expect(entries.size).toBe(0);
  });

  it("serves and caches slashless entity HTML GETs under canonical keys", async () => {
    const entities = [
      ["artist", "sub-focus"],
      ["album", "all-that-jazz"],
      ["label", "hospital-records"],
      ["track", "mb_2b1c4d5e"],
    ] as const;

    for (const [kind, slug] of entities) {
      const response = await dispatchAndSettle(`https://www.fluncle.com/${kind}/${slug}`, {
        accept: "text/html",
      });

      expect(response.status, `/${kind}/${slug}`).toBe(200);
      expect(response.headers.get("x-edge-cache"), `/${kind}/${slug}`).toBe("miss");
    }

    expect(new Set(entries.keys())).toEqual(
      new Set(entities.map(([kind, slug]) => `https://www.fluncle.com/${kind}/${slug}`)),
    );
  });

  it("answers 406 for slashless JSON-only entity requests and redirects slash variants without caching", async () => {
    const entities = [
      ["artist", "sub-focus"],
      ["album", "all-that-jazz"],
      ["label", "hospital-records"],
      ["track", "mb_2b1c4d5e"],
    ] as const;

    for (const [kind, slug] of entities) {
      for (const suffix of ["", "/"]) {
        for (const method of ["GET", "HEAD"] as const) {
          const response = await dispatch(
            `https://www.fluncle.com/${kind}/${slug}${suffix}`,
            { accept: "application/json" },
            method,
          );

          expect(response.status, `${method} /${kind}/${slug}${suffix}`).toBe(suffix ? 308 : 406);
          if (!suffix) {
            expect(response.headers.get("vary")).toBe("Accept");
          }
        }
      }
    }

    expect(entries.size).toBe(0);
  });

  it("marks public HTML rendered with an admin cookie as private and bypasses stored anonymous HTML", async () => {
    const url = "https://www.fluncle.com/artists";
    await dispatchAndSettle(url);
    hoisted.routerFetch.mockImplementation(
      async () => new Response("admin-view", { headers: { "content-type": "text/html" } }),
    );

    for (const path of ["/artists", "/log/abc123", "/artist/sub-focus?page=2"]) {
      const response = await dispatchAndSettle(`https://www.fluncle.com${path}`, {
        cookie: "fluncle_admin=some-grant; other=1",
      });
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-edge-cache")).toBeNull();
      expect(await response.text()).toBe("admin-view");
    }
    expect([...entries.keys()]).toEqual([url]);
    const anonymous = await dispatchAndSettle(url);
    expect(await anonymous.text()).toBe("router-sentinel");
  });

  it.each([
    ["/artists", "text/html", "private, max-age=0"],
    ["/artists", "application/json", undefined],
    ["/api/preview/x", "text/html", undefined],
  ])(
    "preserves existing cache directives and non-public-HTML responses on %s",
    async (path, contentType, cacheControl) => {
      hoisted.routerFetch.mockImplementationOnce(
        async () =>
          new Response("router", {
            headers: {
              "content-type": contentType,
              ...(cacheControl === undefined ? {} : { "cache-control": cacheControl }),
            },
          }),
      );
      const response = await dispatchAndSettle(`https://www.fluncle.com${path}`, {
        cookie: "fluncle_admin=some-grant",
      });
      expect(response.headers.get("cache-control")).toBe(cacheControl ?? null);
      expect(entries.size).toBe(0);
    },
  );

  it("NEVER shared-caches a query variant that would collide onto the canonical entry", async () => {
    await dispatchAndSettle("https://www.fluncle.com/tracks?galaxy=drift", {
      accept: "text/html",
    });
    await dispatchAndSettle("https://www.fluncle.com/artist/sub-focus?page=2", {
      accept: "text/html",
    });
    await dispatchAndSettle("https://www.fluncle.com/artists?page=2&q=x", {
      accept: "text/html",
    });
    await dispatchAndSettle("https://www.fluncle.com/artists?page=abc", {
      accept: "text/html",
    });

    expect(entries.size).toBe(0);
  });

  it("shared-caches a paginated hub's ?page=N under its OWN distinct key (never colliding onto page 1)", async () => {
    await dispatchAndSettle("https://www.fluncle.com/artists?page=2", { accept: "text/html" });
    await dispatchAndSettle("https://www.fluncle.com/artists?page=3", { accept: "text/html" });

    expect(new Set(entries.keys())).toEqual(
      new Set(["https://www.fluncle.com/artists?page=2", "https://www.fluncle.com/artists?page=3"]),
    );

    const page2Key = new Request("https://www.fluncle.com/artists?page=2");
    const stored = await entries.get(page2Key.url)?.clone()?.text();
    const refetched = await dispatch("https://www.fluncle.com/artists?page=2", {
      accept: "text/html",
    });

    expect(refetched.headers.get("x-edge-cache")).toBe("fresh");
    expect(await refetched.text()).toBe(stored);
  });

  it("NEVER shared-caches a non-HTML request or a non-GET", async () => {
    await dispatchAndSettle("https://www.fluncle.com/artists", { accept: "application/json" });
    await worker.fetch(
      new Request("https://www.fluncle.com/artists", {
        headers: { accept: "text/html" },
        method: "POST",
      }),
    );
    await Promise.resolve();

    expect(entries.size).toBe(0);
  });

  it("NEVER shared-caches an account or admin surface", async () => {
    for (const path of ["/account", "/admin", "/admin/tracks", "/recommendations", "/chat"]) {
      await dispatchAndSettle(`https://www.fluncle.com${path}`, { accept: "text/html" });
    }

    expect(entries.size).toBe(0);
  });

  it("stamps the security headers on a cache HIT, not just the cold render", async () => {
    const miss = await dispatchAndSettle("https://www.fluncle.com/artists", {
      accept: "text/html",
    });

    expect(miss.headers.get("x-edge-cache")).toBe("miss");
    expect(miss.headers.get("x-content-type-options")).toBe("nosniff");

    const hit = await dispatch("https://www.fluncle.com/artists", { accept: "text/html" });

    expect(hit.headers.get("x-edge-cache")).toBe("fresh");
    expect(hit.headers.get("x-content-type-options")).toBe("nosniff");
    expect(hit.headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect(hit.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(hit.headers.get("content-security-policy")).toBe(CONTENT_POLICY_WITH_REPORTING);
    expect(hit.headers.get("content-security-policy-report-only")).toBeNull();
    expect(hit.headers.get("reporting-endpoints")).toBe(REPORTING_ENDPOINTS_VALUE);

    expect(
      entries.get("https://www.fluncle.com/artists")?.headers.get("content-security-policy"),
    ).toBeNull();
  });
});

describe("server.ts security headers", () => {
  it("puts nosniff on the REAL oRPC JSON reply (a contract op never escapes the layer)", async () => {
    const response = await dispatch("https://www.fluncle.com/api/v1/search?q=a");

    expect(response.status).toBe(400);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    expect(response.headers.get("content-security-policy")).toBeNull();
    expect(response.headers.get("referrer-policy")).toBeNull();
    expect(response.headers.get("strict-transport-security")).toBeNull();

    expect(await response.json()).toEqual({
      code: "invalid_query",
      message: "Search query must be at least 2 characters",
      ok: false,
    });
  });

  it("gives an SSR HTML document the full document header set", async () => {
    const response = await dispatch("https://www.fluncle.com/about", { accept: "text/html" });

    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect(response.headers.get("content-security-policy")).toBe(CONTENT_POLICY_WITH_REPORTING);
    expect(response.headers.get("content-security-policy-report-only")).toBeNull();

    expect(response.headers.get("reporting-endpoints")).toBe(REPORTING_ENDPOINTS_VALUE);
    expect(await response.text()).toBe("router-sentinel");
  });

  it("leaves a NON-HTML file-route emitter (a feed) with nosniff only — and intact", async () => {
    hoisted.routerFetch.mockImplementationOnce(
      async () =>
        new Response('<?xml version="1.0"?><rss/>', {
          headers: { "cache-control": "public, max-age=600", "content-type": "application/xml" },
        }),
    );

    const response = await dispatch("https://www.fluncle.com/feed.xml");

    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-type")).toBe("application/xml");
    expect(response.headers.get("cache-control")).toBe("public, max-age=600");
    expect(response.headers.get("content-security-policy")).toBeNull();
    expect(response.headers.get("referrer-policy")).toBeNull();
    expect(await response.text()).toBe('<?xml version="1.0"?><rss/>');
  });

  it("keeps the embed route's permissive frame-ancestors — the exemption survives the spine", async () => {
    hoisted.routerFetch.mockImplementationOnce(
      async () =>
        new Response("<!doctype html><html>card</html>", {
          headers: {
            "content-security-policy": "frame-ancestors *",
            "content-type": "text/html; charset=utf-8",
          },
        }),
    );

    const response = await dispatch("https://www.fluncle.com/embed/001.A.01", {
      accept: "text/html",
    });

    expect(response.headers.get("content-security-policy")).toBe("frame-ancestors *");
    expect(response.headers.get("content-security-policy-report-only")).toBeNull();
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  });

  it("stamps an MCP frame and a discovery doc too (no stage bypasses the wrap)", async () => {
    hoisted.handleMcp.mockResolvedValueOnce(
      new Response("{}", { headers: { "content-type": "application/json" } }),
    );
    const mcp = await dispatch("https://www.fluncle.com/mcp");

    expect(mcp.headers.get("x-content-type-options")).toBe("nosniff");

    hoisted.handleAgentDiscovery.mockResolvedValueOnce(
      new Response("# skill", { headers: { "content-type": "text/markdown" } }),
    );
    const discovery = await dispatch("https://www.fluncle.com/.well-known/agent");

    expect(discovery.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("does NOT pin HSTS on a plain-http request (local dev, and the Tor mirror)", async () => {
    const response = await dispatch("http://localhost:3000/about", { accept: "text/html" });

    expect(response.headers.get("strict-transport-security")).toBeNull();

    expect(response.headers.get("content-security-policy")).toBeNull();
    expect(response.headers.get("content-security-policy-report-only")).toBe(CONTENT_POLICY);
    expect(response.headers.get("reporting-endpoints")).toBeNull();
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("impossible entity paths", () => {
  it.each(["album", "artist", "label", "track"])(
    "rejects malformed %s paths before application dispatch",
    async (kind) => {
      for (const value of [
        "format=auto/https:/found.fluncle.com/albums/x.jpg",
        "bad%2Fslug",
        "bad%2F",
        "bad%3Aslug",
        "bad%3Dslug",
        "https",
        "%ZZ",
        "bad.slug",
        "",
      ]) {
        const response = await dispatch(`https://www.fluncle.com/${kind}/${value}`);
        expect(response.status).toBe(404);
      }
      expect(hoisted.getDb).not.toHaveBeenCalled();
      expect(hoisted.routerFetch).not.toHaveBeenCalled();
      expect(hoisted.handleMcp).not.toHaveBeenCalled();
      expect(hoisted.handleAgentDiscovery).not.toHaveBeenCalled();
    },
  );
});

describe("impossible entity fresh-feed paths", () => {
  it.each([
    "/artist/some-artist.fresh.xml",
    "/label/some-label.fresh.xml",
    "/artist/bad%2Fslug/fresh.xml",
    "/label/bad.slug/fresh.xml",
    "/artist//fresh.xml",
    "/album/some-album/fresh.xml",
    "/track/mb_1234-abcd/fresh.xml",
  ])("rejects %s before application dispatch", async (path) => {
    const response = await dispatch(`https://www.fluncle.com${path}`);
    expect(response.status).toBe(404);
    expect(hoisted.routerFetch).not.toHaveBeenCalled();
  });
});

describe("valid entity paths", () => {
  it.each([
    "/album/some-album",
    "/artist/4am-kru",
    "/label/1985",
    "/artist/some-artist/fresh.xml",
    "/label/some-label/fresh.xml",
    "/track/mb_1234-abcd",
    "/track/4uLU6hMCjMI75M1A2tKUQC",
  ])("preserves router dispatch for %s", async (path) => {
    await dispatch(`https://www.fluncle.com${path}`);
    expect(hoisted.routerFetch).toHaveBeenCalledOnce();
  });
});

describe("trailing-slash entity paths", () => {
  it.each(["/album/some-album//", "/artist/4am-kru///"])(
    "redirects %s to its canonical page",
    async (path) => {
      const response = await dispatch(`https://www.fluncle.com${path}`);
      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe(
        `https://www.fluncle.com${path.replace(/\/+$/, "")}`,
      );
    },
  );
});

describe("request lifetime", () => {
  it("stays open for a database operation that outlives the response", async () => {
    let finish = () => {};
    hoisted.routerFetch.mockImplementationOnce(async () => {
      finish = enterDatabaseRequestOperation().release;
      return hoisted.makeRouterResponse();
    });
    let settled = false;

    await dispatch("https://www.fluncle.com/");
    const kept = Promise.all(takeWaitUntilPromises()).then(() => {
      settled = true;
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(settled).toBe(false);

    finish();
    await kept;
  });
});
