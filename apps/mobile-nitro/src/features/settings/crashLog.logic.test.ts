import { describe, expect, it } from "@effect/vitest";

import {
  compactFrame,
  CRASH_LOG_WINDOW_MS,
  createStartupCrashRecord,
  decodeStartupCrashRecords,
  encodeStartupCrashRecords,
  formatStartupCrashReport,
  pruneStartupCrashRecords,
} from "./crashLog.logic.ts";

describe("crashLog.logic", () => {
  it("compacts JS stack frames to function and basename", () => {
    expect(compactFrame("at App (/Users/dev/apps/mobile-nitro/src/App.tsx:42:5)")).toBe(
      "App (App.tsx:42:5)",
    );
    expect(compactFrame("at anonymous (<anonymous>)")).toBe("anonymous");
  });

  it("prunes records older than 7 days and sorts newest first", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    const recent = createStartupCrashRecord(new Error("boom"), undefined, now - 10_000);
    const older = createStartupCrashRecord(new Error("earlier"), undefined, now - 60_000);
    const expired = createStartupCrashRecord(
      new Error("stale"),
      undefined,
      now - CRASH_LOG_WINDOW_MS - 1,
    );
    const encoded = encodeStartupCrashRecords([older, expired, recent]);
    const decoded = decodeStartupCrashRecords(encoded, now);
    expect(decoded.map((r) => r.description)).toEqual(["Error: boom", "Error: earlier"]);
  });

  it("formats empty and populated crash reports", () => {
    expect(formatStartupCrashReport([], { version: "1.0 (34)" })).toBe(
      "Zero 1.0 (34)\nNo startup crashes recorded.",
    );
    const record = createStartupCrashRecord(
      new TypeError("cannot read x"),
      "    at Screen (/app/Screen.tsx:10:2)",
      Date.parse("2026-12-01T12:00:00Z"),
    );
    expect(record.frames).toContain("Screen (Screen.tsx:10:2)");
    const report = formatStartupCrashReport([record], { version: "1.0 (34)" });
    expect(report).toContain("Zero 1.0 (34)");
    expect(report).toContain("2026-12-01T12:00:00.000Z");
    expect(report).toContain("TypeError: cannot read x");
  });

  it("keeps the error line once when the stack already starts with it", () => {
    const error = new TypeError("boom");
    expect(createStartupCrashRecord(error).detail).toBe(error.stack);
  });

  it("keeps the current message when the stack header is stale", () => {
    const error = new Error("boom");
    const stack = error.stack;
    error.message = "boo";
    expect(createStartupCrashRecord(error).detail).toBe(`Error: boo\n${stack}`);
  });

  it("handles corrupt crash log JSON safely", () => {
    expect(decodeStartupCrashRecords("{not valid")).toEqual([]);
    expect(pruneStartupCrashRecords([])).toEqual([]);
  });
});
