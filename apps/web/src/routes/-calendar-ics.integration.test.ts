import { expect, it, vi } from "vitest";
import {
  getRequestScopedDatabaseClient,
  runWithDatabaseRequestScope,
} from "../lib/server/database-request-scope";
import { createIntegrationDb, seedCatalogueTrack, seedTrack } from "../lib/server/integration-db";
import { Route } from "./calendar[.]ics";

it("loads the first 108 published sets in a bounded number of reads and preserves tracklists", async () => {
  const db = await createIntegrationDb();
  try {
    await seedTrack(db, { artists: ["A", "B"], logId: "001.1.1A", title: "First", trackId: "a" });
    await seedTrack(db, { logId: "001.1.1B", title: "Last", trackId: "b" });
    await seedCatalogueTrack(db, { title: "Not a finding", trackId: "other" });
    await db.execute(`with recursive seq(i) as (select 1 union all select i+1 from seq where i < 110)
      insert into mixtapes (id, title, recorded_at, created_at, updated_at, status)
      select printf('mix-%03d', i), 'Set ' || i, case when i != 2 then '2026-03-01' end,
             '2026-01-01', '2026-01-01', case when i = 1 then 'distributing' else 'published' end
      from seq`);
    await db.execute(`insert into mixtape_tracks (mixtape_id, track_id, position) values
      ('mix-003', 'b', 4), ('mix-003', 'other', 2), ('mix-003', 'missing', 3),
      ('mix-003', 'a', 1), ('mix-109', 'a', 1)`);

    const reads = vi.spyOn(db, "execute");
    const body = await runWithDatabaseRequestScope(async () => {
      await getRequestScopedDatabaseClient("primary", async () => db);
      const handlers = Route.options.server?.handlers as { GET: () => Promise<Response> };
      return (await handlers.GET()).text();
    });
    const events = body.replaceAll("\r\n ", "").split("BEGIN:VEVENT").slice(1);
    expect(events).toHaveLength(107);
    expect(events[0]).toContain("UID:mixtape-mix-003@fluncle.com");
    expect(events[0]).toContain("Tracklist:\\nA\\, B — First\\nTest Artist — Last\r\n");
    expect(events[1]).not.toContain("Tracklist:");
    expect(events.at(-1)).toContain("UID:mixtape-mix-109@fluncle.com");
    expect(events.at(-1)).toContain("Tracklist:\\nA\\, B — First\r\n");
    expect(reads.mock.calls.length).toBeLessThanOrEqual(4);
  } finally {
    db.close();
  }
});
