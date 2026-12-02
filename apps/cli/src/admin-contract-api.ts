import {
  type contract,
  getAttention,
  listUnresolvedArtists,
  resolveArtist,
} from "@fluncle/contracts/orpc";
import { type InferContractRouterInputs, type InferContractRouterOutputs } from "@orpc/contract";
import { adminRequest } from "./api";

const adminContract = {
  get_attention: getAttention,
  list_unresolved_artists: listUnresolvedArtists,
  resolve_artist: resolveArtist,
} satisfies Partial<typeof contract>;

type Inputs = InferContractRouterInputs<typeof adminContract>;
type Outputs = InferContractRouterOutputs<typeof adminContract>;

export async function adminContractRequest<Operation extends keyof typeof adminContract>(
  operation: Operation,
  input: Inputs[Operation],
): Promise<Outputs[Operation]> {
  const { method, path } = adminContract[operation]["~orpc"].route;
  if (!path || (method !== "GET" && method !== "POST")) {
    throw new TypeError(operation);
  }

  const params = new Map<string, string | undefined>(Object.entries(input));
  const route = path.replace(/\{([^}]+)\}/g, (_placeholder, key: string) => {
    const value = params.get(key);
    if (value === undefined) {
      throw new TypeError(key);
    }
    params.delete(key);
    return encodeURIComponent(value);
  });

  const query = new URLSearchParams();
  for (const [key, value] of params) {
    if (value !== undefined) {
      query.append(key, value);
    }
  }

  const search = query.size ? `?${query}` : "";
  return adminRequest<Outputs[Operation]>(
    `/api/v1${route}${search}`,
    method === "POST" ? method : undefined,
  );
}
