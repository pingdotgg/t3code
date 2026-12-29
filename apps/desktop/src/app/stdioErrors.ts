// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stream error listeners run outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

// libuv has no name for EDQUOT, so Node reports it as code "UNKNOWN" with the raw errno.
const EDQUOT_ERRNO = NodeOS.constants.errno.EDQUOT;

function isRegularFile(fd: number): boolean {
  try {
    return NodeFS.fstatSync(fd).isFile();
  } catch {
    // macOS revokes the descriptor when the terminal's shell exits.
    return false;
  }
}

// Redirected console output can fail when its log volume is full.
export function handleStdioError(error: unknown, fd: number): void {
  if (typeof error === "object" && error !== null) {
    if ("code" in error && (error.code === "EPIPE" || error.code === "ENOSPC")) return;
    // A closed terminal reports EIO. In a log file it is a real disk error.
    if ("code" in error && error.code === "EIO" && !isRegularFile(fd)) return;
    if (EDQUOT_ERRNO !== undefined && "errno" in error && error.errno === -EDQUOT_ERRNO) return;
  }
  throw error;
}
