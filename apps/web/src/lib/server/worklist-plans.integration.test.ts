import { type Client } from "@libsql/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  capturePlanContracts,
  type PlanContract,
  planViolations,
} from "../../../scripts/db-performance/plan";
import { worklistReads } from "../../../scripts/db-performance/worklist-plans";
import { createIntegrationDb } from "./integration-db";

let contracts: PlanContract[];
let db: Client;

beforeAll(async () => {
  db = await createIntegrationDb();
  contracts = await capturePlanContracts(worklistReads);
});
afterAll(() => db?.close());

it("keeps every worklist read on its selective index", async () => {
  expect(await planViolations(db, contracts)).toEqual([]);
});

it.each([
  ["anchor.unasked.1", "tracks_anchor_order_idx"],
  ["catalogue.ear.1", "tracks_catalogue_ear_idx"],
  ["due-work.ready.1", "due_work_ready_idx"],
  ["follow-digest.releases.1", "tracks_label_cover_idx"],
])("fails %s when %s cannot serve it", async (id, index) => {
  const contract = contracts.find((candidate) => candidate.id === id);
  if (!contract) {
    throw new Error(`${id} plan contract missing`);
  }
  const scratch = await createIntegrationDb();
  try {
    await scratch.execute(`drop index ${index}`);
    const statement = {
      ...contract.statement,
      sql: contract.statement.sql.replace(` indexed by ${index}`, ""),
    };
    expect(await planViolations(scratch, [{ ...contract, statement }])).not.toEqual([]);
  } finally {
    scratch.close();
  }
});
