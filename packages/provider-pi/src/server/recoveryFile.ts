// oxlint-disable-next-line effecttsgo/node-builtin-import -- compare one open file's ctime and identity before and after reading.
import * as NodeFSP from "node:fs/promises";

import { classifyPiRecoverySession } from "./reconcileSession.ts";

const MAX_SESSION_BYTES = 64 * 1024 * 1024;

export async function inspectPiRecoverySession(
  file: string,
  observedHead: string | null,
  prompt: string,
  startedAtMs: number,
) {
  const ambiguous = { kind: "ambiguous", missingTools: [] } as const;
  try {
    // Checked before open: opening a FIFO would block until a writer appears.
    const pre = await NodeFSP.stat(file);
    if (!pre.isFile() || pre.size > MAX_SESSION_BYTES) return ambiguous;
    const handle = await NodeFSP.open(file, "r");
    try {
      const before = await handle.stat();
      if (
        !before.isFile() ||
        before.size > MAX_SESSION_BYTES ||
        before.dev !== pre.dev ||
        before.ino !== pre.ino
      )
        return ambiguous;
      const buffer = Buffer.alloc(before.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, before.size + 1, 0);
      if (bytesRead !== before.size) return ambiguous;
      const bytes = buffer.subarray(0, bytesRead);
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
