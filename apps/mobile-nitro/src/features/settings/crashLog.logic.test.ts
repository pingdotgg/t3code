import { describe, expect, it } from "@effect/vitest";

import {
  compactFrame,
  CRASH_LOG_WINDOW_MS,
  createStartupCrashRecord,
  decodeStartupCrashRecords,
  encodeStartupCrashRecords,
  pruneStartupCrashRecords,
} from "./crashLog.logic.ts";
import { createStartupCrashLog, type StartupCrashStorage } from "./crashLog.ts";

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
  function makeStorage(overrides: Partial<StartupCrashStorage> = {}) {
    let raw: string | undefined;
    const storage: StartupCrashStorage = {
      readCacheFile: overrides.readCacheFile ?? (async () => raw),
      writeCacheFile:
        overrides.writeCacheFile ??
        (async (_path, contents) => {
          raw = contents;
        }),
      removeCacheFiles:
        overrides.removeCacheFiles ??
        (async () => {
          raw = undefined;
        }),
    };
    return {
      storage,
      getRaw: () => raw,
      setRaw: (value: string | undefined) => {
        raw = value;
      },
    };
  }

  it("preserves both records when crash recordings overlap", async () => {
    const firstReadEntered = Promise.withResolvers<void>();
    const releaseFirstRead = Promise.withResolvers<void>();
    let reads = 0;
    const fake = makeStorage({
      readCacheFile: async () => {
        reads += 1;
        if (reads === 1) {
          firstReadEntered.resolve();
          await releaseFirstRead.promise;
        }
        return fake.getRaw();
      },
    });
    const log = createStartupCrashLog(fake.storage);

    const first = log.recordStartupCrash(new Error("first"));
    await firstReadEntered.promise;
    const second = log.recordStartupCrash(new Error("second"));
    releaseFirstRead.resolve();
    await Promise.all([first, second]);

    const records = await log.loadStartupCrashRecords();
    expect(records.map((record) => record.description).toSorted()).toEqual([
      "Error: first",
      "Error: second",
    ]);
  });

  it("leaves the log empty when cleared during an in-flight recording", async () => {
    const readEntered = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let reads = 0;
    const fake = makeStorage({
      readCacheFile: async () => {
        reads += 1;
        if (reads === 1) {
          readEntered.resolve();
          await releaseRead.promise;
        }
        return fake.getRaw();
      },
    });
    const log = createStartupCrashLog(fake.storage);

    const recording = log.recordStartupCrash(new Error("in-flight"));
    await readEntered.promise;
    const clearing = log.clearStartupCrashRecords();
    releaseRead.resolve();
    await Promise.all([recording, clearing]);

    expect(fake.getRaw()).toBeUndefined();
    expect(await log.loadStartupCrashRecords()).toEqual([]);
  });

  it("does not poison subsequent recordings or clears after storage failures", async () => {
    let writes = 0;
    let removes = 0;
    const fake = makeStorage({
      writeCacheFile: async (_path, contents) => {
        writes += 1;
        if (writes === 1) throw new Error("disk full");
        fake.setRaw(contents);
      },
      removeCacheFiles: async () => {
        removes += 1;
        if (removes === 1) throw new Error("remove failed");
        fake.setRaw(undefined);
      },
    });
    const log = createStartupCrashLog(fake.storage);

    await log.recordStartupCrash(new Error("failed write"));
    await log.recordStartupCrash(new Error("recovered"));
    expect((await log.loadStartupCrashRecords()).map((record) => record.description)).toEqual([
      "Error: recovered",
    ]);

    await log.clearStartupCrashRecords();
    await log.clearStartupCrashRecords();
    expect(fake.getRaw()).toBeUndefined();
    expect(await log.loadStartupCrashRecords()).toEqual([]);
  });
});
