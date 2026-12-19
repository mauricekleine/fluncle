import { describe, expect, it } from "vitest";
import {
  DATABASE_ADMISSION_DIRECT_READ_RETRY_AFTER_MS,
  DATABASE_ADMISSION_HEAD_RETRY_AFTER_MS,
  DATABASE_ADMISSION_MAX_RETRY_AFTER_MS,
  type DatabaseAdmissionYieldReason,
  parseStoreEpochMarker,
  suggestedRetryAfterMs,
} from "./database-admission";

describe("suggestedRetryAfterMs", () => {
  it.each<DatabaseAdmissionYieldReason>(["database-health", "public-latency", "write-latency"])(
    "backs a %s yield off for the full ceiling whatever the queue depth",
    (reason) => {
      expect(suggestedRetryAfterMs(reason, 0)).toBe(DATABASE_ADMISSION_MAX_RETRY_AFTER_MS);
      expect(suggestedRetryAfterMs(reason, 50)).toBe(DATABASE_ADMISSION_MAX_RETRY_AFTER_MS);
    },
  );

  it("backs a direct-read-latency yield off for its own fixed interval", () => {
    expect(suggestedRetryAfterMs("direct-read-latency", 0)).toBe(
      DATABASE_ADMISSION_DIRECT_READ_RETRY_AFTER_MS,
    );
    expect(suggestedRetryAfterMs("direct-read-latency", 9)).toBe(
      DATABASE_ADMISSION_DIRECT_READ_RETRY_AFTER_MS,
    );
  });

  it("scales a queue yield by the contenders ahead and never passes the ceiling", () => {
    expect(suggestedRetryAfterMs("queue", 0)).toBe(DATABASE_ADMISSION_HEAD_RETRY_AFTER_MS);
    expect(suggestedRetryAfterMs("queue", 2)).toBe(DATABASE_ADMISSION_HEAD_RETRY_AFTER_MS * 3);
    expect(suggestedRetryAfterMs("queue", 1_000)).toBe(DATABASE_ADMISSION_MAX_RETRY_AFTER_MS);
  });

  it("treats a negative ahead count as the head of the queue", () => {
    expect(suggestedRetryAfterMs("queue", -3)).toBe(DATABASE_ADMISSION_HEAD_RETRY_AFTER_MS);
  });
});

describe("parseStoreEpochMarker", () => {
  it.each([
    ["1", 1],
    ["42", 42],
    ["0", 0],
    ["999999999", 999_999_999],
  ])("reads the stored marker %j as epoch %d", (marker, epoch) => {
    expect(parseStoreEpochMarker(marker)).toBe(epoch);
  });

  it.each([
    undefined,
    null,
    7,
    "",
    " 3",
    "3 ",
    "-1",
    "1.5",
    "1e3",
    "0x10",
    "1000000000",
    "telemetry:3",
  ])("reads the malformed marker %j as epoch 0 so the store stays draining", (marker) => {
    expect(parseStoreEpochMarker(marker)).toBe(0);
  });
});
