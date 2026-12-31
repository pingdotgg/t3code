import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";

/** The RN app keeps these in its own SQLite store, not in client-runtime, so Nitro has a file too. */
export const PREFERENCES_FILE = "preferences.json";

let reading: Promise<string | undefined> | undefined;

/**
 * Reads the saved preferences, once, off the JavaScript thread. Apart from `preferences.ts` so that launch
 * can start the read before that module and what it imports are evaluated.
 */
export function readPreferencesFile(): Promise<string | undefined> {
  return (reading ??= readDocumentFileMovedFromCache(t3Platform(), PREFERENCES_FILE).catch(
    () => undefined,
  ));
}
