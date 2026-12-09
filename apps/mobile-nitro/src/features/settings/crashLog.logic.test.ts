import { describe, expect, it } from "@effect/vitest";

import { compactFrame, CRASH_LOG_WINDOW_MS, createStartupCrashRecord, decodeStartupCrashRecords, encodeStartupCrashRecords, pruneStartupCrashRecords, formatStartupCrashReport } from "./crashLog.logic.ts";
import { createStartupCrashLog } from "./crashLog.ts";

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

  it("keeps the error line once when the stack already starts with it", () => {
    const error = new TypeError("boom");
    expect(createStartupCrashRecord(error).detail).toBe(error.stack);

    const emptyMessageError = new Error("");
    emptyMessageError.stack = "Error\n    at App (App.tsx:42:5)";
    const record = createStartupCrashRecord(emptyMessageError);
    expect(record.description).toBe("Error");
    expect(record.detail).toBe(emptyMessageError.stack);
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

describe("crashLog", () => {
  it("runs overlapping records and clears in call order", async () => {
    let raw: string | undefined;
    const releaseFirstRead = Promise.withResolvers<void>();
    let gate: Promise<void> | undefined = releaseFirstRead.promise;
    const log = createStartupCrashLog({
      readCacheFile: async () => {
        const pending = gate;
        gate = undefined;
        await pending;
        return raw;
      },
      writeCacheFile: async (_path, contents) => {
        raw = contents;
      },
      removeCacheFiles: async () => {
        raw = undefined;
      },
    });

    const pending = [
      log.recordStartupCrash(new Error("cleared")),
      log.clearStartupCrashRecords(),
      log.recordStartupCrash(new Error("first")),
      log.recordStartupCrash(new Error("second")),
    ];
    releaseFirstRead.resolve();
    await Promise.all(pending);

    const records = await log.loadStartupCrashRecords();
    expect(records.map((record) => record.description).toSorted()).toEqual([
      "Error: first",
      "Error: second",
    ]);
  });
});
