// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem has no free-space API.
import * as NodeFS from "node:fs";

import * as Predicate from "effect/Predicate";

export const SQLITE_FULL = 13;
// SQLITE_IOERR and SQLITE_CANTOPEN: Windows also reports a full disk this way, but so do other faults.
const AMBIGUOUS_SQLITE_CODES = new Set([10, 14]);
// More than SQLite needs to open a database, because a failed start gives some space back.
const MIN_FREE_BYTES = 1024 * 1024;

const isNearlyFull = (directory: string): boolean => {
  try {
    const disk = NodeFS.statfsSync(directory);
    return disk.blocks > 0 && disk.bsize > 0 && disk.bavail * disk.bsize < MIN_FREE_BYTES;
  } catch {
    return false;
  }
};

/** Whether `error` or one of its causes came from the disk that holds `directory` being full. */
export const isDiskFullError = (error: unknown, directory: string): boolean => {
  const seen = new Set<unknown>();
  let cause = error;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if ("code" in cause && cause.code === "ENOSPC") return true;
    if ("errcode" in cause && typeof cause.errcode === "number") {
      // node:sqlite reports extended codes whose low byte is the primary code.
      const code = cause.errcode & 0xff;
      if (code === SQLITE_FULL) return true;
      if (AMBIGUOUS_SQLITE_CODES.has(code) && isNearlyFull(directory)) return true;
    }
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
};
