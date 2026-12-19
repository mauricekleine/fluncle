import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_TOKEN,
  OPERATOR_TOKEN,
  readJson,
  req,
  setAdminTokenEnv,
  warmOrpcRouter,
} from "./orpc-test-kit";

const receipts = vi.hoisted(() => ({
  inspectOperationReceipt: vi.fn(),
  reconcileOperationReceipt: vi.fn(),
  repairStaleOperationReceipts: vi.fn(),
}));

vi.mock("./db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./db")>()),
  getDb: async () => ({}),
}));
vi.mock("./operation-receipts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./operation-receipts")>()),
  ...receipts,
}));

beforeAll(setAdminTokenEnv);
warmOrpcRouter();
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

const OPERATION_KEY = "health.snapshot:producer:2026-12-19T00:00:00.000Z";
const RESOLVE = {
  operationId: "health.snapshot",
  operationKey: OPERATION_KEY,
  requestDigest: "a".repeat(64),
};
const FOUND = {
  createdAt: "2026-12-19T00:00:00.000Z",
  operationId: "health.snapshot",
  outcome: "found" as const,
  resultIdentity: "snapshot-1",
  state: "accepted" as const,
  terminalAt: null,
  updatedAt: "2026-12-19T00:00:01.000Z",
};
const EMPTY_RECEIPT = {
  createdAt: null,
  operationId: null,
  outcome: "not-found",
  resultIdentity: null,
  state: null,
  terminalAt: null,
  updatedAt: null,
};

async function call(path: string, body: unknown, token: string | null = AGENT_TOKEN) {
  const { handleOrpc } = await import("./orpc");
  return handleOrpc(req(`/admin/operation-receipts/${path}`, "POST", token ?? undefined, body));
}

describe("get_operation_receipt", () => {
  it("reports an accepted receipt as still in progress", async () => {
    receipts.inspectOperationReceipt.mockResolvedValue(FOUND);

    const response = await call("inspect", { operationKey: OPERATION_KEY });

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({
      ok: true,
      receipt: {
        createdAt: FOUND.createdAt,
        operationId: "health.snapshot",
        outcome: "in-progress",
        resultIdentity: "snapshot-1",
        state: "accepted",
        terminalAt: null,
        updatedAt: FOUND.updatedAt,
      },
    });
  });

  it("returns an all-null receipt for an unknown key", async () => {
    receipts.inspectOperationReceipt.mockResolvedValue({ outcome: "not-found" });

    const response = await call("inspect", { operationKey: OPERATION_KEY });

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, receipt: EMPTY_RECEIPT });
  });

  it("answers 503 when the receipt cannot be inspected safely", async () => {
    receipts.inspectOperationReceipt.mockResolvedValue({ outcome: "lookup-failed" });

    const response = await call("inspect", { operationKey: OPERATION_KEY });

    expect(response?.status).toBe(503);
  });

  it("refuses an anonymous caller before any receipt read", async () => {
    const response = await call("inspect", { operationKey: OPERATION_KEY }, null);

    expect(response?.status).toBe(401);
    expect(receipts.inspectOperationReceipt).not.toHaveBeenCalled();
  });

  it("rejects a malformed operation key before any receipt read", async () => {
    const response = await call("inspect", { operationKey: " leading-space" });

    expect(response?.status).toBe(400);
    expect(receipts.inspectOperationReceipt).not.toHaveBeenCalled();
  });
});

describe("resolve_operation_receipt", () => {
  it("tells a health snapshot with no receipt that a retry is safe", async () => {
    receipts.inspectOperationReceipt.mockResolvedValue({ outcome: "not-found" });

    const response = await call("resolve", RESOLVE);

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({
      ok: true,
      receipt: { ...EMPTY_RECEIPT, outcome: "safely-retryable" },
    });
    expect(receipts.reconcileOperationReceipt).not.toHaveBeenCalled();
  });

  it("keeps any other operation with no receipt at not-found", async () => {
    receipts.inspectOperationReceipt.mockResolvedValue({ outcome: "not-found" });

    const response = await call("resolve", { ...RESOLVE, operationId: "crawl.phase" });

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, receipt: EMPTY_RECEIPT });
    expect(receipts.reconcileOperationReceipt).not.toHaveBeenCalled();
  });

  it("carries the digest-bound reconciliation outcome over the stored receipt", async () => {
    receipts.inspectOperationReceipt.mockResolvedValue({ ...FOUND, state: "committed" });
    receipts.reconcileOperationReceipt.mockResolvedValue({ outcome: "conflict" });

    const response = await call("resolve", RESOLVE);

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toMatchObject({
      ok: true,
      receipt: { outcome: "conflict", state: "committed" },
    });
    expect(receipts.reconcileOperationReceipt).toHaveBeenCalledWith({
      client: {},
      ...RESOLVE,
    });
  });

  it.each([
    ["the inspection", { outcome: "lookup-failed" }, undefined],
    ["the reconciliation", FOUND, { outcome: "lookup-failed" }],
  ])("answers 503 when %s cannot be read safely", async (_step, inspection, reconciliation) => {
    receipts.inspectOperationReceipt.mockResolvedValue(inspection);
    receipts.reconcileOperationReceipt.mockResolvedValue(reconciliation);

    const response = await call("resolve", RESOLVE);

    expect(response?.status).toBe(503);
  });

  it("rejects a request digest that is not 64 lowercase hex before any receipt read", async () => {
    const response = await call("resolve", { ...RESOLVE, requestDigest: "A".repeat(64) });

    expect(response?.status).toBe(400);
    expect(receipts.inspectOperationReceipt).not.toHaveBeenCalled();
  });
});

describe("reconcile_operation_receipts", () => {
  const BODY = { limit: 10, staleBefore: "2026-12-19T02:00:00+01:00" };

  it("lets the operator repair a page, normalizing the cutoff to UTC", async () => {
    receipts.repairStaleOperationReceipts.mockResolvedValue({ repaired: 2, scanned: 3 });

    const response = await call("reconcile", BODY, OPERATOR_TOKEN);

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, repaired: 2, scanned: 3 });
    expect(receipts.repairStaleOperationReceipts).toHaveBeenCalledWith({
      client: {},
      limit: 10,
      staleBefore: "2026-12-19T01:00:00.000Z",
    });
  });

  it("403s the agent before any repair", async () => {
    const response = await call("reconcile", BODY, AGENT_TOKEN);

    expect(response?.status).toBe(403);
    expect(receipts.repairStaleOperationReceipts).not.toHaveBeenCalled();
  });

  it("rejects a page above the repair ceiling before any repair", async () => {
    const response = await call("reconcile", { ...BODY, limit: 101 }, OPERATOR_TOKEN);

    expect(response?.status).toBe(400);
    expect(receipts.repairStaleOperationReceipts).not.toHaveBeenCalled();
  });
});
