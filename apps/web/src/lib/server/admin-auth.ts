import { getCookie } from "@tanstack/react-start/server";
import { constantTimeEqual, deriveSigningSubkey, signWithKey, verifyWithKey } from "./auth-signing";
import { readEnv, readOptionalEnv } from "./env";
import { readCookie } from "./http-cookies";
import { jsonError } from "./http-errors";
import { type SpotifyProfile } from "./spotify";

function parseAllowList(value: string, lowercase: boolean): Set<string> {
  return new Set(
    value.split(",").flatMap((entry) => {
      const trimmed = lowercase ? entry.trim().toLowerCase() : entry.trim();
      return trimmed ? [trimmed] : [];
    }),
  );
}

export async function isAllowedSpotifyUser(profile: SpotifyProfile): Promise<boolean> {
  const allowedEmails = parseAllowList(await readEnv("ADMIN_ALLOWED_EMAILS"), true);
  const allowedIds = parseAllowList(
    (await readOptionalEnv("ADMIN_ALLOWED_SPOTIFY_IDS")) ?? "",
    false,
  );
  const email = profile.email?.trim().toLowerCase();

  return (email !== undefined && allowedEmails.has(email)) || allowedIds.has(profile.id);
}

export const ADMIN_COOKIE_NAME = "fluncle_admin";

export const ADMIN_GRANT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const GRANT_KEY_LABEL = "fluncle/admin-grant-cookie/v1";

export const ADMIN_GRANT_EPOCH_KEY = "admin_grant_epoch";

async function readGrantEpoch(): Promise<number> {
  const { getSetting } = await import("./settings");
  const raw = await getSetting(ADMIN_GRANT_EPOCH_KEY);

  if (raw === undefined) {
    return 0;
  }

  const trimmed = raw.trim();
  const parsed = Number(trimmed);

  if (!trimmed || !Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Malformed ${ADMIN_GRANT_EPOCH_KEY}`);
  }

  return parsed;
}

export async function revokeAdminGrants(): Promise<number> {
  const { setSetting } = await import("./settings");
  const next = await readGrantEpoch().then(
    (epoch) => epoch + 1,
    () => Math.floor(Date.now() / 1000),
  );

  await setSetting(ADMIN_GRANT_EPOCH_KEY, String(next));

  return next;
}

async function grantSigningKey(): Promise<Buffer> {
  return deriveSigningSubkey(await readEnv("ADMIN_SESSION_SECRET"), GRANT_KEY_LABEL);
}

export async function signGrant(): Promise<string> {
  const [key, epoch] = await Promise.all([grantSigningKey(), readGrantEpoch()]);

  return signWithKey(key, { epoch, iat: Date.now(), role: "admin" });
}

export async function verifyGrant(value: string | null | undefined): Promise<boolean> {
  if (!value) {
    return false;
  }

  try {
    const payload = verifyWithKey(await grantSigningKey(), value, ADMIN_GRANT_MAX_AGE_MS);

    if (payload.role !== "admin") {
      return false;
    }

    if (typeof payload.epoch !== "number" || !Number.isInteger(payload.epoch)) {
      return false;
    }

    return payload.epoch >= (await readGrantEpoch());
  } catch {
    return false;
  }
}

export async function isAdminRequest(): Promise<boolean> {
  return verifyGrant(getCookie(ADMIN_COOKIE_NAME));
}

export function grantCookie(value: string): string {
  return [
    `${ADMIN_COOKIE_NAME}=${value}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${Math.floor(ADMIN_GRANT_MAX_AGE_MS / 1000)}`,
    ...(import.meta.env.DEV ? [] : ["Secure"]),
  ].join("; ");
}

export function clearedGrantCookie(): string {
  return [
    `${ADMIN_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
    ...(import.meta.env.DEV ? [] : ["Secure"]),
  ].join("; ");
}

export type AdminRole = "operator" | "agent";

const AGENT_TOKEN_ENV_NAMES = ["FLUNCLE_AGENT_TOKEN", "FLUNCLE_SOLITON_AGENT_TOKEN"] as const;

type AdminCredential = { carrier: "bearer" | "cookie"; role: AdminRole };

export async function resolveAdminCredential(request: Request): Promise<AdminCredential | null> {
  const header = request.headers.get("Authorization");
  const prefix = "Bearer ";
  const token = header?.startsWith(prefix) ? header.slice(prefix.length) : undefined;

  if (token) {
    const operatorToken = await readOptionalEnv("FLUNCLE_API_TOKEN");

    if (operatorToken && constantTimeEqual(token, operatorToken)) {
      return { carrier: "bearer", role: "operator" };
    }

    for (const name of AGENT_TOKEN_ENV_NAMES) {
      const agentToken = await readOptionalEnv(name);

      if (agentToken && constantTimeEqual(token, agentToken)) {
        return { carrier: "bearer", role: "agent" };
      }
    }
  }

  if (await hasValidAdminCookie(request)) {
    return { carrier: "cookie", role: "operator" };
  }

  return null;
}

export async function adminRole(request: Request): Promise<AdminRole | null> {
  return (await resolveAdminCredential(request))?.role ?? null;
}

const STATE_CHANGING_METHODS = new Set(["DELETE", "PATCH", "POST", "PUT"]);

export function hasBearerHeader(request: Request): boolean {
  return request.headers.get("Authorization")?.startsWith("Bearer ") ?? false;
}

export function requireAdminMutationOrigin(
  request: Request,
  carrier: AdminCredential["carrier"],
): Response | undefined {
  if (!STATE_CHANGING_METHODS.has(request.method.toUpperCase()) || carrier === "bearer") {
    return undefined;
  }

  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  const requestOrigin = new URL(request.url).origin;

  if (origin) {
    return origin === requestOrigin
      ? undefined
      : jsonError(403, "invalid_origin", "Invalid request origin");
  }

  if (!referer) {
    return jsonError(403, "invalid_origin", "Missing request origin");
  }

  try {
    return new URL(referer).origin === requestOrigin
      ? undefined
      : jsonError(403, "invalid_origin", "Invalid request origin");
  } catch {
    return jsonError(403, "invalid_origin", "Invalid request origin");
  }
}

export async function requireAdmin(request: Request): Promise<Response | undefined> {
  return (await adminRole(request)) ? undefined : unauthorized();
}

export async function requireOperator(request: Request): Promise<Response | undefined> {
  const role = await adminRole(request);

  if (role === "operator") {
    return undefined;
  }

  return role === "agent" ? forbidden() : unauthorized();
}

export async function requireAdminMutation(
  request: Request,
  requiredRole?: "operator",
): Promise<Response | undefined> {
  const credential = await resolveAdminCredential(request);
  if (!credential) {
    return unauthorized();
  }
  if (requiredRole === "operator" && credential.role !== "operator") {
    return forbidden();
  }

  return requireAdminMutationOrigin(request, credential.carrier);
}

export async function hasValidAdminCookie(request: Request): Promise<boolean> {
  return verifyGrant(readCookie(request.headers.get("cookie"), ADMIN_COOKIE_NAME));
}

function unauthorized(): Response {
  return jsonError(401, "unauthorized", "Missing or invalid admin token");
}

function forbidden(): Response {
  return jsonError(403, "forbidden", "This action requires the operator role");
}
