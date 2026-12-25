import * as Predicate from "effect/Predicate";

const SQLITE_FULL = 13;

/** True when a file or SQLite write failed because the disk, quota or database is out of space. */
export function isStorageFullError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let value = error;
  while (Predicate.isObject(value) && !seen.has(value)) {
    seen.add(value);
    if ("code" in value && (value.code === "ENOSPC" || value.code === "EDQUOT")) return true;
    // node:sqlite uses extended result codes; their low byte is the primary code.
    if (
      "errcode" in value &&
      typeof value.errcode === "number" &&
      (value.errcode & 0xff) === SQLITE_FULL
    ) {
      return true;
    }
    value = "cause" in value ? value.cause : undefined;
  }
  return false;
}
