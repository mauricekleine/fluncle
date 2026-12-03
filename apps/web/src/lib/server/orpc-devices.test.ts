import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiUrl,
  jsonRequest,
  OPERATOR_TOKEN,
  readJson,
  setAdminTokenEnv,
  warmOrpcRouter,
} from "./orpc-test-kit";

const enforceRateLimit = vi.fn();
const registerDevice = vi.fn();
const deregisterDevice = vi.fn();
const sweepPushReceipts = vi.fn();

vi.mock("./account-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./account-data")>();

  return {
    ...actual,
    enforceRateLimit: (...args: unknown[]) => enforceRateLimit(...args),
  };
});

vi.mock("./devices", () => ({
  deregisterDevice: (...args: unknown[]) => deregisterDevice(...args),
  registerDevice: (...args: unknown[]) => registerDevice(...args),
}));

vi.mock("./push", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./push")>();

  return {
    ...actual,
    sweepPushReceipts: (...args: unknown[]) => sweepPushReceipts(...args),
  };
});

const TOKEN = "ExponentPushToken[abc123]";

function register(payload: unknown): Request {
  return jsonRequest(apiUrl("/devices"), "POST", payload);
}

function deregister(token: string): Request {
  return new Request(apiUrl(`/devices/${encodeURIComponent(token)}`), { method: "DELETE" });
}

function sweep(query: string, token?: string): Request {
  return new Request(apiUrl(`/admin/push/receipts/sweep${query}`), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    method: "POST",
  });
}

warmOrpcRouter();

beforeAll(setAdminTokenEnv);

beforeEach(() => {
  enforceRateLimit.mockReset();
  registerDevice.mockReset();
  deregisterDevice.mockReset();
  sweepPushReceipts.mockReset();
  enforceRateLimit.mockResolvedValue(undefined);
  registerDevice.mockResolvedValue(undefined);
  deregisterDevice.mockResolvedValue(undefined);
  sweepPushReceipts.mockResolvedValue({ checked: 0, pending: 0, pruned: 0 });
});

describe("POST /devices (register_device)", () => {
  it("registers the device under the register_device rate limit", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(
      register({
        appVersion: "1.4.0",
        mutedCategories: ["mixtapes"],
        platform: "ios",
        token: TOKEN,
      }),
    );

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true });
    expect(registerDevice).toHaveBeenCalledWith({
      appVersion: "1.4.0",
      mutedCategories: ["mixtapes"],
      platform: "ios",
      token: TOKEN,
    });
    expect(enforceRateLimit.mock.calls[0]?.[0]).toMatchObject({
      action: "register_device",
      limit: 20,
      windowMs: 60 * 60 * 1000,
    });
  });

  it("answers a spent window with the 429 and never registers", async () => {
    enforceRateLimit.mockResolvedValue(
      Response.json(
        { code: "rate_limited", message: "Too many requests. Try again later.", ok: false },
        { status: 429 },
      ),
    );

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(register({ platform: "android", token: TOKEN }));

    expect(response?.status).toBe(429);
    expect(await readJson(response)).toMatchObject({ code: "rate_limited", ok: false });
    expect(registerDevice).not.toHaveBeenCalled();
  });

  it.each([
    ["a token that is not an Expo push token", { platform: "ios", token: "not-a-token" }],
    ["an unknown platform", { platform: "windows", token: TOKEN }],
    ["an unknown muted category", { mutedCategories: ["spam"], platform: "ios", token: TOKEN }],
  ])("400s %s without registering", async (_label, payload) => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(register(payload));

    expect(response?.status).toBe(400);
    expect(await readJson(response)).toMatchObject({ ok: false });
    expect(registerDevice).not.toHaveBeenCalled();
  });

  it("answers a failed write with a server fault", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    registerDevice.mockRejectedValue(new Error("database unavailable"));

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(register({ platform: "ios", token: TOKEN }));

    expect(response?.status).toBe(500);
    expect(await readJson(response)).toEqual({
      code: "error",
      message: "Internal error",
      ok: false,
    });
  });
});

describe("DELETE /devices/{token} (deregister_device)", () => {
  it("deregisters the device named in the path", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(deregister(TOKEN));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true });
    expect(deregisterDevice).toHaveBeenCalledWith(TOKEN);
  });

  it("400s a path that is not an Expo push token without deregistering", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(deregister("not-a-token"));

    expect(response?.status).toBe(400);
    expect(deregisterDevice).not.toHaveBeenCalled();
  });
});

describe("POST /admin/push/receipts/sweep (sweep_push_receipts)", () => {
  it("refuses a request with no admin token before sweeping", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(sweep(""));

    expect(response?.status).toBe(401);
    expect(sweepPushReceipts).not.toHaveBeenCalled();
  });

  it.each([
    ["", { dryRun: false, limit: 100 }],
    ["?dryRun=true&limit=25", { dryRun: true, limit: 25 }],
    ["?dryRun=1&limit=0", { dryRun: true, limit: 100 }],
    ["?dryRun=yes&limit=abc", { dryRun: false, limit: 100 }],
    ["?limit=-5", { dryRun: false, limit: 100 }],
  ])("reads the query %j as %j", async (query, options) => {
    sweepPushReceipts.mockResolvedValue({ checked: 3, pending: 1, pruned: 2 });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(sweep(query, OPERATOR_TOKEN));

    expect(response?.status).toBe(200);
    expect(sweepPushReceipts).toHaveBeenCalledWith(options);
    expect(await readJson(response)).toEqual({
      checked: 3,
      dryRun: options.dryRun,
      ok: true,
      pending: 1,
      pruned: 2,
    });
  });
});
