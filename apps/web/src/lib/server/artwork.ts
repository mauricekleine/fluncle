import { env, waitUntil } from "cloudflare:workers";
import { FOUND_BASE } from "../media";
import { OWNED_MASTER_MAX_PX, readImageSize } from "./cover-masters";
import { edgeCache } from "./edge-cache";
import { logEvent } from "./log";

const ARTWORK_PATH = /^\/artwork\/(64|128|300|640)\/((?:albums|artists|labels)\/[a-z0-9-]+\.jpg)$/;

async function thumbnail(key: string, width: number): Promise<Response | undefined> {
  const object = await env.VIDEOS.get(key);

  if (!object || object.size > 5_000_000) {
    await object?.body.cancel();
    return undefined;
  }

  const bytes = await object.arrayBuffer();
  const size = readImageSize(bytes);

  if (
    !size ||
    new DataView(bytes).getUint16(0) !== 0xffd8 ||
    !size.height ||
    !size.width ||
    Math.max(size.width, size.height) > OWNED_MASTER_MAX_PX
  ) {
    return undefined;
  }

  let body = bytes;

  if (size.width > width) {
    const { PhotonImage, resize, SamplingFilter } = await import("@cf-wasm/photon");
    using image = PhotonImage.new_from_byteslice(new Uint8Array(bytes));
    const height = Math.max(1, Math.round((size.height * width) / size.width));
    using resized = resize(image, width, height, SamplingFilter.Lanczos3);
    const jpeg = resized.get_bytes_jpeg(83);

    if (jpeg.byteLength < bytes.byteLength) {
      body = new Uint8Array(jpeg).buffer;
    }
  }

  return new Response(body, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=604800, immutable",
      "Content-Type": "image/jpeg",
    },
  });
}

export async function serveArtwork(request: Request, url: URL): Promise<Response> {
  const match = ARTWORK_PATH.exec(url.pathname);
  const key = match?.[2];

  if (!key || !/^\?v=\d{1,16}$/.test(url.search)) {
    return new Response(null, { status: 404 });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { headers: { Allow: "GET, HEAD" }, status: 405 });
  }

  const cache = edgeCache();
  const cacheKey = new Request(url.href);
  const hit = await cache?.match(cacheKey).catch(() => undefined);
  const response =
    hit ??
    (await thumbnail(key, Number(match[1])).catch((error: unknown) => {
      logEvent("warn", "artwork.thumbnail-failed", { error });
      return undefined;
    }));

  if (!response) {
    return new Response(null, {
      headers: { "Cache-Control": "no-store", Location: `${FOUND_BASE}/${key}${url.search}` },
      status: 302,
    });
  }

  if (!hit && cache) {
    waitUntil(cache.put(cacheKey, response.clone()).catch(() => undefined));
  }

  const out = new Response(request.method === "HEAD" ? null : response.body, response);
  out.headers.set("x-edge-cache", hit ? "hit" : "miss");
  return out;
}
