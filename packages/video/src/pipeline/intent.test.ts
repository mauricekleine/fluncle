import { describe, expect, test } from "bun:test";

import { generateIntentStub, RENDER_INTENT_SCHEMA, validateRenderIntent } from "./intent";

const binding = {
  axis: "density",
  band: "bass",
  element: "fog",
  intendedStrength: "strong",
};

const intent = { ...generateIntentStub("track123", "004.9.9Z"), bindings: [binding] };

describe("validateRenderIntent", () => {
  test("returns the same object for a well-formed intent, with or without a coordinate", () => {
    expect(validateRenderIntent(intent)).toBe(intent as never);

    const unminted = generateIntentStub("track123", null);
    expect(validateRenderIntent(unminted)).toBe(unminted);
  });

  test("refuses a value that is not an intent object", () => {
    for (const raw of [null, undefined, "intent", 7, []]) {
      expect(validateRenderIntent(raw)).toBeNull();
    }
  });

  test("refuses another schema version", () => {
    expect(validateRenderIntent({ ...intent, schema: `${RENDER_INTENT_SCHEMA}0` })).toBeNull();
  });

  test.each([
    ["trackId", 7],
    ["logId", undefined],
    ["vehicle", undefined],
    ["concept", null],
    ["dropMs", "13000"],
    ["climax", undefined],
    ["climax", { atMs: "0", colour: "red", form: "bloom" }],
    ["climax", { atMs: 0, form: "bloom" }],
    ["bindings", undefined],
    ["bindings", {}],
  ])("refuses a bad %s (%p)", (field, value) => {
    expect(validateRenderIntent({ ...intent, [field]: value })).toBeNull();
  });

  test.each([
    ["band", "treble2"],
    ["axis", "hue"],
    ["intendedStrength", "medium"],
    ["element", undefined],
  ])("one binding with a bad %s refuses the whole intent", (field, value) => {
    expect(
      validateRenderIntent({ ...intent, bindings: [binding, { ...binding, [field]: value }] }),
    ).toBeNull();
  });
});
