import { expect, test } from "bun:test";

import { classifyPaths } from "../quality/classifier.mjs";

test("style spike changes run Python tests in the focused quality plan", () => {
  const plan = classifyPaths(["scripts/discovery/style_spike.py"]);

  expect(plan.lanes.scripts).toBe(true);
  expect(plan.lanes.python).toBe(true);
  expect(plan.full).toBe(false);
  expect(plan.lanes.e2e).toBe(false);
  expect(plan.unknownFiles).toEqual([]);
});
