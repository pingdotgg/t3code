// oxlint-disable effecttsgo/node-builtin-import -- Error mapping is synchronous and FileSystem is not.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Predicate from "effect/Predicate";

export const SQLITE_FULL = 13;
// SQLITE_IOERR and SQLITE_CANTOPEN: macOS and Windows also report a full disk this way, but so do other faults.
const AMBIGUOUS_SQLITE_CODES = new Set([10, 14]);
// More than SQLite needs to open a database, because a failed start gives some space back.
const PROBE_BYTES = 1024 * 1024;

// A real write, because a full APFS volume still reports about 20 MB free.
const isWriteRefusedAsFull = (directory: string): boolean => {
  const probe = NodePath.join(directory, `.disk-full-probe-${NodeCrypto.randomUUID()}`);
  try {
    const file = NodeFS.openSync(probe, "wx");
    try {
      // Unlinked before the write, so the system frees the space even if this process is killed.
      NodeFS.unlinkSync(probe);
      NodeFS.writeFileSync(file, Buffer.alloc(PROBE_BYTES), { flush: true });
    } finally {
      NodeFS.closeSync(file);
    }
    return false;
  } catch (error) {
    return Predicate.isObject(error) && "code" in error && error.code === "ENOSPC";
  }
};

/** Whether `error` or one of its causes came from the disk that holds `directory` being full. */
export const isDiskFullError = (error: unknown, directory: string): boolean => {
  const seen = new Set<unknown>();
  let ambiguous = false;
  let cause = error;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if ("code" in cause && cause.code === "ENOSPC") return true;
    if ("errcode" in cause && typeof cause.errcode === "number") {
      // node:sqlite reports extended codes whose low byte is the primary code.
      const code = cause.errcode & 0xff;
      if (code === SQLITE_FULL) return true;
      ambiguous ||= AMBIGUOUS_SQLITE_CODES.has(code);
    }
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return ambiguous && isWriteRefusedAsFull(directory);
};
