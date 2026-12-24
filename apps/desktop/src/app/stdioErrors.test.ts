// @effect-diagnostics nodeBuiltinImport:off -- The check reads a real file descriptor.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import { assert, it } from "vite-plus/test";

import { handleStdioError } from "./stdioErrors.ts";

const errorWithCode = (code: string, errno?: number) =>
  Object.assign(new Error(code), { code, errno });
const EDQUOT_ERRNO = NodeOS.constants.errno.EDQUOT;

it.each(["EPIPE", "ENOSPC", "EIO"])("ignores %s on console output", (code) => {
  assert.doesNotThrow(() => handleStdioError(errorWithCode(code), -1));
});

// Node reports EDQUOT as UNKNOWN because libuv has no name for it.
it.skipIf(EDQUOT_ERRNO === undefined)("ignores EDQUOT on console output", () => {
  assert.doesNotThrow(() => handleStdioError(errorWithCode("UNKNOWN", -(EDQUOT_ERRNO ?? 0)), -1));
});

it("rethrows other console output errors", () => {
  assert.throws(() => handleStdioError(errorWithCode("EACCES"), -1), "EACCES");
  assert.throws(() => handleStdioError(errorWithCode("UNKNOWN", -5), -1), "UNKNOWN");
});

it("rethrows a disk error from console output redirected to a file", () => {
  const fd = NodeFS.openSync(import.meta.filename, "r");
  try {
    assert.throws(() => handleStdioError(errorWithCode("EIO"), fd), "EIO");
  } finally {
    NodeFS.closeSync(fd);
  }
});
