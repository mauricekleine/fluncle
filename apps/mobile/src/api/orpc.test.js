import { expect, mock, test } from "bun:test";
import { createORPCClient } from "@orpc/client";
import { OpenAPILink } from "@orpc/openapi-client/fetch";
import { hydrate, QueryClient } from "@tanstack/react-query";
import { contract } from "@fluncle/contracts/orpc";
import { mobileInputs } from "../../scripts/generate-routes.mjs";
import { routes } from "./routes.gen";
import { API_BASE } from "@/config";

test.each(["bun", "browser"])(
  "query hooks and persisted mutations keep the full contract out of %s startup",
  async (target) => {
    const bundle = await Bun.build({
      entrypoints: [
        import.meta.resolveSync("./hooks.ts"),
        import.meta.resolveSync("./mutation-defaults.ts"),
      ],
      metafile: true,
      target,
    });
    expect(bundle.success).toBe(true);
    const inputs = Object.keys(bundle.metafile.inputs);
    expect(inputs.some((path) => path.endsWith("api/routes.gen.ts"))).toBe(true);
    expect(inputs.filter((path) => path.includes("packages/contracts/src/orpc/"))).toEqual([]);
  },
);

test("mobile requests and restored submissions match the shared OpenAPI contract", async () => {
  expect(Object.keys(routes).sort()).toEqual(Object.keys(mobileInputs).sort());
  const calls = [];
  let status = 200;
  const original = globalThis.fetch;
  const capture = mock(async (request) => {
    calls.push([request.method, request.url, [...request.headers], await request.text()]);
    return Response.json(
      status === 200 ? { ok: true } : { code: "NOT_FOUND", defined: false, message: "Missing" },
      { status },
    );
  });
  const client = new QueryClient();
  try {
    globalThis.fetch = capture;
    const { apiClient } = await import("./orpc");
    const { registerMutationDefaults } = await import("./mutation-defaults");
    const reference = createORPCClient(new OpenAPILink(contract, { url: `${API_BASE}/api/v1` }));
    for (const [name, input] of Object.entries(mobileInputs)) {
      calls.length = 0;
      const expected = await reference[name](input);
      expect(await apiClient[name](input)).toEqual(expected);
      expect(calls).toHaveLength(2);
      expect(calls[1], `${name} changed. Run bun apps/mobile/scripts/generate-routes.mjs`).toEqual(
        calls[0],
      );
    }

    calls.length = 0;
    await reference.submit_track(mobileInputs.submit_track);
    registerMutationDefaults(client);
    hydrate(client, {
      mutations: [
        {
          mutationKey: ["fluncle", "submit_track"],
          state: { isPaused: true, status: "pending", variables: mobileInputs.submit_track },
        },
      ],
      queries: [],
    });
    await client.resumePausedMutations();
    const [submission] = client.getMutationCache().getAll();
    expect(submission.options.scope).toEqual({ id: "submit_track" });
    expect(submission.state.status).toBe("success");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);

    status = 404;
    for (const api of [reference, apiClient]) {
      await expect(api.get_track(mobileInputs.get_track)).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Missing",
        status: 404,
      });
    }
  } finally {
    globalThis.fetch = original;
    capture.mockImplementation(original);
    client.clear();
  }
});
