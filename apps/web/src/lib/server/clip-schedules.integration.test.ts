import { type Client, type Transaction, type TransactionMode } from "@libsql/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getRequestScopedDatabaseClient,
  runWithDatabaseRequestScope,
} from "./database-request-scope";
import { createIntegrationDb, seedTrack } from "./integration-db";
import {
  AGENT_TOKEN,
  OPERATOR_TOKEN,
  readJson,
  req,
  setAdminTokenEnv,
  warmOrpcRouter,
} from "./orpc-test-kit";

let db: Client;

beforeAll(setAdminTokenEnv);
warmOrpcRouter();

beforeEach(async () => {
  db = await createIntegrationDb();
  await seedTrack(db, { logId: "001.1.1A", trackId: "track" });
  await db.batch(
    [
      `insert into recordings (id, title, duration_ms, created_at, updated_at)
       values ('raw','Raw',60000,'x','x'), ('minted','Mix',60000,'x','x')`,
      `insert into mixtapes (id, recording_id, title, log_id, created_at, updated_at)
       values ('mix','minted','Mix','002.F.1A','x','x')`,
      `insert into recording_cues (id, recording_id, position, start_ms, finding_id, artists_text, title_text, created_at, updated_at)
       values ('a','raw',1,0,'track','A','First','x','x'),
              ('b','raw',2,30000,null,'B, C','Second','x','x')`,
      `insert into mixtape_clips (id, recording_id, in_ms, out_ms, x_offset, caption, created_at, updated_at)
       values ('one','raw',0,20000,0,' Intro ','x','x'),
              ('two','raw',35000,50000,0,null,'x','x'),
              ('mix','minted',0,20000,0,'Mix','x','x'),
              ('orphan','gone',0,20000,0,null,'x','x')`,
      `insert into mixtape_clip_social_posts (id, clip_id, platform, status, scheduled_for, postiz_id, posted_url, created_at, updated_at)
       values ('old','mix','instagram','posted','2100-01-01T00:00:00.000Z','posted','url','x','x'),
              ('tail','tail','instagram','scheduled','2099-01-01T00:00:00.000Z',null,null,'x','x')`,
    ],
    "write",
  );
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

function schedule(clipIds: string[], token = OPERATOR_TOKEN) {
  return runWithDatabaseRequestScope(async () => {
    await getRequestScopedDatabaseClient("primary", async () => db);
    const { handleOrpc } = await import("./orpc");
    return handleOrpc(req("/admin/clips/schedule", "POST", token, { clipIds }));
  });
}

function observeTransaction(observe: (tx: Transaction) => void) {
  const transaction = db.transaction.bind(db);
  return vi.spyOn(db, "transaction").mockImplementationOnce(async (mode?: TransactionMode) => {
    const tx = await transaction(mode);
    observe(tx);
    return tx;
  });
}

async function posts() {
  const result = await db.execute(`select clip_id, caption, scheduled_for, posted_url, postiz_id
     from mixtape_clip_social_posts where status = 'scheduled' and clip_id <> 'tail'
     order by scheduled_for`);
  return result.rows.map((row) => [
    row.clip_id,
    row.caption,
    row.scheduled_for,
    row.posted_url,
    row.postiz_id,
  ]);
}

describe("set_clip_schedules", () => {
  it("rejects agents and leaves an empty operator selection untouched", async () => {
    const open = vi.spyOn(db, "transaction");
    expect((await schedule(["one"], AGENT_TOKEN))?.status).toBe(403);
    expect(await readJson(await schedule([]))).toEqual({ ok: true, scheduled: 0 });
    expect(open).not.toHaveBeenCalled();
    expect(await posts()).toEqual([]);
  });

  it("chains each occurrence after the scheduled tail and rebuilds each caption on the next request", async () => {
    vi.mocked(Math.random)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0.25)
      .mockReturnValueOnce(0.75);
    const result = await schedule(["two", "mix", "one", "two"]);
    expect(result?.status).toBe(200);
    expect(await readJson(result)).toEqual({ ok: true, scheduled: 4 });
    expect(await posts()).toEqual([
      ["mix", "Mix\n\nfluncle://002.F.1A", "2099-01-02T22:30:00.000Z", null, null],
      ["one", "Intro\n\nfluncle://001.1.1A", "2099-01-03T23:00:00.000Z", null, null],
      ["two", "B, C — Second", "2099-01-04T23:00:00.000Z", null, null],
    ]);
    await db.execute("update recording_cues set title_text = 'Changed' where id = 'b'");
    expect((await schedule(["two"]))?.status).toBe(200);
    expect((await posts()).at(-1)).toEqual([
      "two",
      "B, C — Changed",
      "2099-01-05T23:00:00.000Z",
      null,
      null,
    ]);
  });

  it.each([
    ["missing", "clip_not_found"],
    ["orphan", "recording_not_found"],
  ])("commits just the valid prefix before %s", async (id, code) => {
    const response = await schedule(["one", id, "two"]);
    expect(response?.status).toBe(404);
    expect(await readJson(response)).toMatchObject({ code });
    expect(await posts()).toEqual([
      ["one", "Intro\n\nfluncle://001.1.1A", "2099-01-02T00:00:00.000Z", null, null],
    ]);
  });

  it("shares reads across a long selection inside one write transaction", async () => {
    let reads = 0;
    const writes: number[] = [];
    const open = observeTransaction((tx) => {
      const execute = tx.execute.bind(tx);
      const batch = tx.batch.bind(tx);
      vi.spyOn(tx, "execute").mockImplementation((statement) => {
        reads += 1;
        return execute(statement);
      });
      vi.spyOn(tx, "batch").mockImplementation((statements) => {
        writes.push(statements.length);
        return batch(statements);
      });
    });
    const ids = Array.from({ length: 130 }, (_, i) => (i % 2 ? "one" : "two"));
    expect(await readJson(await schedule(ids))).toEqual({ ok: true, scheduled: 130 });
    expect(open).toHaveBeenCalledExactlyOnceWith("write");
    expect(reads).toBeLessThanOrEqual(7);
    expect(writes).toEqual([100, 30]);
    expect((await posts()).map((row) => row[2])).toEqual([
      "2099-05-10T00:00:00.000Z",
      "2099-05-11T00:00:00.000Z",
    ]);
  });

  it("rolls back earlier batches when a later read fails", async () => {
    observeTransaction((tx) => {
      const batch = tx.batch.bind(tx);
      vi.spyOn(tx, "batch").mockImplementationOnce(async (statements) => {
        const results = await batch(statements);
        vi.spyOn(tx, "execute").mockRejectedValueOnce(new Error("Read failed"));
        return results;
      });
    });
    const ids = Array.from({ length: 101 }, () => "one");
    expect((await schedule(ids))?.status).toBe(500);
    expect(await posts()).toEqual([]);
  });

  it("preserves the write error when rollback also fails", async () => {
    const failure = new Error("Write failed");
    observeTransaction((tx) => {
      vi.spyOn(tx, "batch").mockRejectedValueOnce(failure);
      vi.spyOn(tx, "rollback").mockRejectedValueOnce(new Error("Rollback failed"));
    });
    const { scheduleClips } = await import("./clips");
    await runWithDatabaseRequestScope(async () => {
      await getRequestScopedDatabaseClient("primary", async () => db);
      await expect(scheduleClips(["one"])).rejects.toBe(failure);
    });
    expect(await posts()).toEqual([]);
  });

  it("reports an unknown commit outcome without replaying the selection", async () => {
    observeTransaction((tx) => {
      const commit = tx.commit.bind(tx);
      vi.spyOn(tx, "commit").mockImplementationOnce(async () => {
        await commit();
        throw new Error("Commit reply lost");
      });
    });
    expect((await schedule(["one", "two"]))?.status).toBe(500);
    expect((await posts()).map((row) => row[2])).toEqual([
      "2099-01-02T00:00:00.000Z",
      "2099-01-03T00:00:00.000Z",
    ]);
  });

  it("rolls back on a lost write reply and retries against the original tail", async () => {
    observeTransaction((tx) => {
      const batch = tx.batch.bind(tx);
      vi.spyOn(tx, "batch").mockImplementationOnce(async (statements) => {
        await batch(statements);
        throw new Error("Write reply lost");
      });
    });
    expect((await schedule(["one", "two"]))?.status).toBe(500);
    expect(await posts()).toEqual([]);
    expect((await schedule(["one", "two"]))?.status).toBe(200);
    expect((await posts()).map((row) => row[2])).toEqual([
      "2099-01-02T00:00:00.000Z",
      "2099-01-03T00:00:00.000Z",
    ]);
  });
});
