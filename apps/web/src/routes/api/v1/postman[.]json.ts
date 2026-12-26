import { createFileRoute } from "@tanstack/react-router";
import { generateOpenApiDocument } from "../../../lib/server/orpc";
import { openApiToPostman } from "../../../lib/server/openapi-to-postman";

let body: string | undefined;

export const Route = createFileRoute("/api/v1/postman.json")({
  server: {
    handlers: {
      GET: async () => {
        body ??= JSON.stringify(openApiToPostman(await generateOpenApiDocument()));

        return new Response(body, {
          headers: {
            "Cache-Control": "public, max-age=3600",
            "Content-Type": "application/json",
          },
        });
      },
    },
  },
});
