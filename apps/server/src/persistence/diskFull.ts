// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem has no synchronous API.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Error mapping is synchronous.
import * as NodePath from "node:path";

import * as Predicate from "effect/Predicate";

export const SQLITE_FULL = 13;
// SQLITE_IOERR and SQLITE_CANTOPEN: macOS and Windows also report a full disk this way, but so do other faults.
const AMBIGUOUS_SQLITE_CODES = new Set([10, 14]);
// More than SQLite needs to open a database, because a failed start gives some space back.
const PROBE_BYTES = 1024 * 1024;

// A real write, because a full APFS volume still reports about 20 MB free.
const isWriteRefusedAsFull = (directory: string): boolean => {
  const probe = NodePath.join(directory, ".disk-full-probe");
  let full = false;
  try {
    NodeFS.writeFileSync(probe, Buffer.alloc(PROBE_BYTES), { flush: true });
  } catch (error) {
    full = Predicate.isObject(error) && "code" in error && error.code === "ENOSPC";
  }
  try {
    NodeFS.rmSync(probe, { force: true });
  } catch {
    // The next probe overwrites it.
  }
  return full;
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
      if (AMBIGUOUS_SQLITE_CODES.has(code) && isWriteRefusedAsFull(directory)) return true;
    }
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
};
