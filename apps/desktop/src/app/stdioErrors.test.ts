import { assert, it } from "vite-plus/test";

import { handleStdioError } from "./stdioErrors.ts";

const errorWithCode = (code: string, errno?: number) =>
  Object.assign(new Error(code), { code, errno });

it.each(["EPIPE", "EIO"])("ignores %s on console output", (code) => {
  assert.doesNotThrow(() => handleStdioError(errorWithCode(code), -1));
});
