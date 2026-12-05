import { t3Platform } from "../../platform/native.ts";
import {
  createStartupCrashRecord,
  decodeStartupCrashRecords,
  encodeStartupCrashRecords,
  pruneStartupCrashRecords,
  type StartupCrashRecord,
} from "./crashLog.logic.ts";

export { formatStartupCrashReport, type StartupCrashRecord } from "./crashLog.logic.ts";

const CRASH_LOG_FILE = "startup-crashes.json";

export async function loadStartupCrashRecords(): Promise<ReadonlyArray<StartupCrashRecord>> {
  try {
    const raw = await t3Platform().readCacheFile(CRASH_LOG_FILE);
    return decodeStartupCrashRecords(raw);
  } catch {
    return [];
  }
}

export async function recordStartupCrash(error: unknown, componentStack?: string): Promise<void> {
  try {
    const existing = await loadStartupCrashRecords();
    const next = pruneStartupCrashRecords([
      createStartupCrashRecord(error, componentStack),
      ...existing,
    ]);
    await t3Platform().writeCacheFile(CRASH_LOG_FILE, encodeStartupCrashRecords(next));
  } catch {
    // Recording a crash must never throw during startup failure handling.
  }
}

export async function clearStartupCrashRecords(): Promise<void> {
  try {
    await t3Platform().removeCacheFiles(CRASH_LOG_FILE);
  } catch {
    // Ignore missing or unwritable file.
  }
}
