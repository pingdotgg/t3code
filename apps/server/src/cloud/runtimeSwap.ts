// @effect-diagnostics nodeBuiltinImport:off -- Shared with the standalone launcher, which has no Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { isExactServiceVersion } from "./serviceProtocol.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";

/** A swap moves the runtime it replaces to `<versions>/.previous-XXXXXX/<version>` first. */
export const RUNTIME_SWAP_HOLDER_PREFIX = ".previous-";

const isPresent = (target: string) =>
  NodeFSP.lstat(target).then(
    () => true,
    // Only a confirmed absence lets a held runtime move back.
    (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
  );

/**
 * Moves back each held runtime whose version directory is missing, as when the swapping process
 * died between its two renames. The caller holds the versions directory's selection lock.
 */
export async function restoreHeldRuntimes(versionsDir: string): Promise<Array<string>> {
  const restored: Array<string> = [];
  const entries = await NodeFSP.readdir(versionsDir).catch((): Array<string> => []);
  for (const holder of entries.filter((entry) => entry.startsWith(RUNTIME_SWAP_HOLDER_PREFIX))) {
    const holderDir = NodePath.join(versionsDir, holder);
    const held = await NodeFSP.readdir(holderDir).catch((): Array<string> => []);
    for (const version of held) {
      const target = NodePath.join(versionsDir, version);
      if (!isExactServiceVersion(version) || (await isPresent(target))) continue;
      await NodeFSP.rename(NodePath.join(holderDir, version), target);
      restored.push(version);
    }
    // Only an emptied holder goes; one still holding a replaced runtime waits for prune.
    await NodeFSP.rmdir(holderDir).catch(() => undefined);
  }
  return restored;
}

/** {@link restoreHeldRuntimes} under the selection lock swaps take, when any holder exists. */
export async function restoreInterruptedRuntimeSwaps(versionsDir: string): Promise<Array<string>> {
  const entries = await NodeFSP.readdir(versionsDir).catch((): Array<string> => []);
  if (!entries.some((entry) => entry.startsWith(RUNTIME_SWAP_HOLDER_PREFIX))) return [];
  const release = await acquireServiceSelectionLock(versionsDir);
  try {
    return await restoreHeldRuntimes(versionsDir);
  } finally {
    release();
  }
}
