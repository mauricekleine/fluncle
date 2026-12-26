import { assert, expect, it, vi } from "vitest";
import { Route as openApiRoute } from "../../routes/api/v1/openapi[.]json";
import { Route as postmanRoute } from "../../routes/api/v1/postman[.]json";
import { openApiToPostman } from "./openapi-to-postman";
import * as orpc from "./orpc";

it.each([
  { contentType: "application/openapi+json", name: "OpenAPI", route: openApiRoute },
  { contentType: "application/json", name: "Postman", route: postmanRoute },
])(
  "retries $name generation and reuses only the serialized body",
  async ({ contentType, name, route }) => {
    const handlers = route.options.server?.handlers;
    assert.isDefined(handlers);
    const { GET } = handlers as { GET: () => Promise<Response> };
    const document = await orpc.generateOpenApiDocument();
    const expected = JSON.stringify(name === "OpenAPI" ? document : openApiToPostman(document));
    using generate = vi
      .spyOn(orpc, "generateOpenApiDocument")
      .mockRejectedValueOnce(new Error("failed"));

    await expect(GET()).rejects.toThrow("failed");
    const [dropped, concurrent] = await Promise.all([GET(), GET()]);
    expect(generate).toHaveBeenCalledTimes(3);
    dropped.headers.delete("Content-Type");
    await dropped.body?.cancel();

    for (const response of [concurrent, await GET(), await GET()]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
      expect(response.headers.get("Content-Type")).toBe(contentType);
      expect(await response.text()).toBe(expected);
    }
    expect(generate).toHaveBeenCalledTimes(3);
  },
);
