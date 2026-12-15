import { describe, expect, it } from "vite-plus/test";

import synthetic from "./fixtures/factory-status.synthetic.json";
import {
  isFactoryReadingStale,
  readFactoryStatusText,
  resolveFactoryStatusReading,
  STALE_AFTER_MS,
} from "./state";

describe("readFactoryStatusText", () => {
  it("maps no stored row to empty", () => {
    expect(readFactoryStatusText(null)).toEqual({ state: "empty" });
  });

  it("maps malformed raw JSON text to unreadable", () => {
    const status = {
      schemaVersion: 1,
      capturedAt: 1,
      mac: { label: "Synthetic" },
    };
    const reading = readFactoryStatusText(JSON.stringify(status));
    expect(reading.state).toBe("unreadable");
  });

  it("maps an RPC failure to failed instead of empty", () => {
    expect(
      resolveFactoryStatusReading({
        data: null,
        error: "database locked",
        isSuccess: false,
      }),
    ).toEqual({ state: "failed" });
  });

  it("checklist 37: a reading past the freshness limit is stale", () => {
    const capturedAt = 1_765_800_000_000;
    expect(isFactoryReadingStale(capturedAt, capturedAt + STALE_AFTER_MS)).toBe(false);
    expect(isFactoryReadingStale(capturedAt, capturedAt + STALE_AFTER_MS + 1)).toBe(true);
  });

  it("checklist 37: no answer and no error yet is waiting", () => {
    expect(resolveFactoryStatusReading({ data: null, error: null, isSuccess: false })).toEqual({
      state: "waiting",
    });
  });

  it("checklist 37: a stored row that fits the contract is ready", () => {
    const reading = readFactoryStatusText(JSON.stringify(synthetic));
    expect(reading.state).toBe("ready");
  });
});
