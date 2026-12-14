// oxlint-disable-next-line effecttsgo/node-builtin-import -- compare one open file's ctime and identity before and after reading.
import * as NodeFSP from "node:fs/promises";

import { classifyPiRecoverySession } from "./reconcileSession.ts";

export async function inspectPiRecoverySession(
  file: string,
  observedHead: string | null,
  prompt: string,
  startedAtMs: number,
) {
  const ambiguous = { kind: "ambiguous", missingTools: [] } as const;
  try {
    const handle = await NodeFSP.open(file, "r");
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > 64 * 1024 * 1024) return ambiguous;
      const bytes = await handle.readFile();
      const after = await handle.stat();
      const current = await NodeFSP.stat(file);
      if (
        before.size !== bytes.length ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        before.dev !== current.dev ||
        before.ino !== current.ino ||
        after.size !== current.size ||
        after.mtimeMs !== current.mtimeMs ||
        after.ctimeMs !== current.ctimeMs ||
        bytes.at(-1) !== 10
      )
        return ambiguous;
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return classifyPiRecoverySession(contents, observedHead, prompt, startedAtMs);
    } finally {
      await handle.close();
    }
  } catch {
    return ambiguous;
  }
}
