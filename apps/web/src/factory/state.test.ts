import { describe, expect, it } from "vite-plus/test";

import { readFactoryStatusText, resolveFactoryStatusReading } from "./state";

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
});
