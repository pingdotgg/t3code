import {
  createStartupCrashRecord,
  decodeStartupCrashRecords,
  encodeStartupCrashRecords,
  pruneStartupCrashRecords,
  type StartupCrashRecord,
} from "./crashLog.logic.ts";

export { formatStartupCrashReport, type StartupCrashRecord } from "./crashLog.logic.ts";

const CRASH_LOG_FILE = "startup-crashes.json";

export interface StartupCrashStorage {
  readonly readCacheFile: (path: string) => Promise<string | undefined>;
  readonly writeCacheFile: (path: string, contents: string) => Promise<void>;
  readonly removeCacheFiles: (path: string) => Promise<void>;
}

const loadPlatform = () =>
  import("../../platform/native.ts").then(({ t3Platform }) => t3Platform());

const nativeStorage: StartupCrashStorage = {
  readCacheFile: async (path) => (await loadPlatform()).readCacheFile(path),
  writeCacheFile: async (path, contents) => (await loadPlatform()).writeCacheFile(path, contents),
  removeCacheFiles: async (path) => (await loadPlatform()).removeCacheFiles(path),
};

export function createStartupCrashLog(storage: StartupCrashStorage = nativeStorage) {
  let queue: Promise<void> = Promise.resolve();

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const readRecords = async (): Promise<ReadonlyArray<StartupCrashRecord>> => {
    try {
      return decodeStartupCrashRecords(await storage.readCacheFile(CRASH_LOG_FILE));
    } catch {
      return [];
    }
  };

  return {
    loadStartupCrashRecords: (): Promise<ReadonlyArray<StartupCrashRecord>> => enqueue(readRecords),
    recordStartupCrash: (error: unknown, componentStack?: string): Promise<void> =>
      enqueue(async () => {
        try {
          const existing = await readRecords();
          const next = pruneStartupCrashRecords([
            createStartupCrashRecord(error, componentStack),
            ...existing,
          ]);
          await storage.writeCacheFile(CRASH_LOG_FILE, encodeStartupCrashRecords(next));
        } catch {
          // Recording a crash must never throw during startup failure handling.
        }
      }),
    clearStartupCrashRecords: (): Promise<void> =>
      enqueue(async () => {
        try {
          await storage.removeCacheFiles(CRASH_LOG_FILE);
        } catch {
          // Ignore missing or unwritable file.
        }
      }),
  };
}

export const { loadStartupCrashRecords, recordStartupCrash, clearStartupCrashRecords } =
  createStartupCrashLog();
