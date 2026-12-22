import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { type Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIntegrationDb } from "./integration-db";
import { hotPageReads } from "../../../scripts/db-performance/hot-page-plans";
import { applyHotPageStatistics } from "../../../scripts/db-performance/hot-page-statistics";
import {
  capturePlanContracts,
  explainPlanContract,
  type PlanContract,
  planViolations,
} from "../../../scripts/db-performance/plan";

let db: Client;
let contracts: PlanContract[];
beforeAll(async () => {
  db = await createIntegrationDb();
  contracts = await capturePlanContracts(hotPageReads);
});
afterAll(() => db?.close());

function artistBandContract(): PlanContract {
  const contract = contracts.find((c) => c.id === "track.artist-band.exclude-record.1");
  if (!contract) {
    throw new Error("artist band plan contract missing");
  }
  return contract;
}

function withArtistBandIndex(replacement: string): PlanContract {
  const contract = artistBandContract();
  const sql = contract.statement.sql.replace(/indexed by sqlite_autoindex_tracks_1/i, replacement);
  expect(sql).not.toBe(contract.statement.sql);
  return { ...contract, statement: { ...contract.statement, sql } };
}

for (const statistics of ["absent", "representative"] as const) {
  describe(`hot public page plans with ${statistics} statistics`, () => {
    beforeAll(async () => {
      if (statistics === "representative") {
        await applyHotPageStatistics(db);
      }
    });
    it("keeps every registered read on its selective access paths with all current indexes", async () => {
      const statisticsTable = await db.execute(
        "SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'",
      );
      expect(statisticsTable.rows.length).toBe(statistics === "absent" ? 0 : 1);
      expect(await planViolations(db, contracts)).toEqual([]);
    });
    it("rejects the artist-band catalogue-range search under competing statistics", async () => {
      const analysis = await explainPlanContract(
        db,
        withArtistBandIndex("indexed by tracks_sitemap_indexable_cover_idx"),
      );
      expect(analysis.violations).toContainEqual(
        expect.stringContaining("forbidden access path for tracks:"),
      );
      expect(analysis.details).toContainEqual(
        expect.stringMatching(
          /SEARCH tracks USING COVERING INDEX tracks_sitemap_indexable_cover_idx \(duplicate_of_track_id=\? AND dismissed_at=\?\)/i,
        ),
      );
    });
  });
}

it("catches the unpinned artist band with the track-id-extended sitemap index", async () => {
  const scratch = await createIntegrationDb();
  try {
    const { details, violations } = await explainPlanContract(scratch, withArtistBandIndex(""));
    expect(violations).toContainEqual(expect.stringContaining("forbidden access path for tracks:"));
    expect(details).toContainEqual(
      expect.stringMatching(
        /tracks_sitemap_indexable_cover_idx \(duplicate_of_track_id=\? AND dismissed_at=\?\)/i,
      ),
    );
  } finally {
    scratch.close();
  }
});

it("selects the full web test lane for competing-index and migration changes", () => {
  const selections = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { classifyPaths } from "./scripts/quality/classifier.mjs";
     import { commandsForLane } from "./scripts/quality/run-lane.mjs";
     process.stdout.write(JSON.stringify(process.argv.slice(1).map(file => {
       const plan = classifyPaths([file]);
       return {packages:plan.packages, commands:commandsForLane(plan, "packages")};
     })));`,
        "apps/web/src/db/schema.ts",
        "apps/web/drizzle/0204_fearless_nighthawk.sql",
      ],
      { cwd: fileURLToPath(new URL("../../../../../", import.meta.url)), encoding: "utf8" },
    ),
  ) as { packages: string[]; commands: { args: string[] }[] }[];
  for (const selection of selections) {
    expect(selection.packages).toContain("@fluncle/web");
    expect(selection.commands).toContainEqual(
      expect.objectContaining({ args: expect.arrayContaining(["test", "--filter=@fluncle/web"]) }),
    );
    expect(
      selection.commands.every((command) =>
        command.args.every((arg) => !arg.startsWith("--changed")),
      ),
    ).toBe(true);
  }
});
