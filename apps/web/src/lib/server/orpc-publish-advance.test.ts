import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_TOKEN,
  OPERATOR_TOKEN,
  readJson,
  req,
  setAdminTokenEnv,
  warmOrpcRouter,
} from "./orpc-test-kit";

const advancePublishQueue = vi.fn();
const setPublishAdvancePaused = vi.fn();

vi.mock("./publish-advance", () => ({
  advancePublishQueue: (...args: unknown[]) => advancePublishQueue(...args),
  setPublishAdvancePaused: (...args: unknown[]) => setPublishAdvancePaused(...args),
}));

const ADVANCE = "/admin/social/publish/advance";
const STATE = "/admin/social/publish/advance/state";

beforeAll(setAdminTokenEnv);

warmOrpcRouter();

beforeEach(() => {
  vi.clearAllMocks();
});

describe("oRPC advance_publish_queue — the tier", () => {
  it("401s with no token", async () => {
    const { handleOrpc } = await import("./orpc");

    expect((await handleOrpc(req(ADVANCE, "POST", undefined, {})))?.status).toBe(401);
  });

  it("lets the BOX (agent token) tick the advance — it holds no Postiz key, it triggers", async () => {
    advancePublishQueue.mockResolvedValue({
      candidates: 0,
      failed: [],
      held: [],
      paused: true,
      pushed: [],
    });

    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(req(ADVANCE, "POST", AGENT_TOKEN, {}));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({
      candidates: 0,
      failed: [],
      held: [],
      ok: true,
      paused: true,
      pushed: [],
    });
    expect(advancePublishQueue).toHaveBeenCalledTimes(1);
  });

  it("403s the agent on the KILL SWITCH — the box may tick it, never turn it on", async () => {
    const { handleOrpc } = await import("./orpc");

    expect((await handleOrpc(req(STATE, "PUT", AGENT_TOKEN, { paused: false })))?.status).toBe(403);
    expect(setPublishAdvancePaused).not.toHaveBeenCalled();
  });

  it("lets the OPERATOR flip the kill switch", async () => {
    const { handleOrpc } = await import("./orpc");
    const response = await handleOrpc(req(STATE, "PUT", OPERATOR_TOKEN, { paused: true }));

    expect(response?.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, paused: true });
    expect(setPublishAdvancePaused).toHaveBeenCalledWith(true);
  });
});
