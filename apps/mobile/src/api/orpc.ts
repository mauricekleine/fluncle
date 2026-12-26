import { type ContractRouterClient } from "@orpc/contract";
import { createORPCClient } from "@orpc/client";
import { type JsonifiedClient } from "@orpc/openapi-client";
import { OpenAPILink } from "@orpc/openapi-client/fetch";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { type contract } from "@fluncle/contracts/orpc";
import { routes } from "@/api/routes.gen";
import { API_BASE } from "@/config";

const link = new OpenAPILink(routes, {
  url: `${API_BASE}/api/v1`,
});

type MobileContract = Pick<typeof contract, keyof typeof routes>;

export const apiClient: JsonifiedClient<ContractRouterClient<MobileContract>> =
  createORPCClient(link);

export const orpc = createTanstackQueryUtils(apiClient);
