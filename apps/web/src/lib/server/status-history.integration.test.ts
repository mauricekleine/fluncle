import { expect, it } from "vitest";
import {
  getRequestScopedDatabaseClient,
  runWithDatabaseRequestScope,
} from "./database-request-scope";
import { createIntegrationDb } from "./integration-db";
import { getServiceCheckSamples } from "./status";

it("returns only public history in time order, keeping insertion order for simultaneous checks", async () => {
  await runWithDatabaseRequestScope(async () => {
    const db = await getRequestScopedDatabaseClient("primary", () => createIntegrationDb());
    try {
      expect(await getServiceCheckSamples()).toEqual({});
      const oldest = "2026-06-25T00:00:00.000Z";
      const later = "2026-06-25T00:01:00.000Z";
      await db.execute({
        args: [later, oldest, later, oldest, later],
        sql: `insert into service_check_samples (id, service, status, latency_ms, at) values
          ('z', 'web', 'down', 27, ?),
          ('hidden', 'cron.turso-usage', 'ok', 1, ?),
          ('db', 'db', 'ok', null, ?),
          ('b', 'web', 'ok', 5, ?),
          ('a', 'web', 'degraded', 9, ?)`,
      });

      expect(await getServiceCheckSamples()).toEqual({
        db: [{ at: later, status: "ok" }],
        web: [{ at: oldest, status: "ok" }, { status: "down" }, { status: "degraded" }],
      });
    } finally {
      db.close();
    }
  });
});
