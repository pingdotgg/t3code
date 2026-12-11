// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Deletes a worktree folder after moving it to `aside` in one rename, the point of no return:
 * a folder it cannot empty refuses before that, and Windows refuses to rename a folder with a
 * file open in it. Past the rename nothing moves back, since a partial delete cannot be undone.
 */
export async function removeWorktreeFolder(worktreePath: string, aside: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const nodeFs =
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  const fs = nodeFs.promises;
  // Unlinking needs write access to the parent folder, so only a folder with entries needs it.
  // Windows ignores that bit on folders.
  const checkEmptiable = async (folder: string): Promise<void> => {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    if (entries.length > 0) await fs.access(folder, nodeFs.constants.W_OK | nodeFs.constants.X_OK);
    for (const entry of entries) {
      if (entry.isDirectory()) await checkEmptiable(NodePath.join(folder, entry.name));
    }
  };
  // oxlint-disable-next-line t3code/no-global-process-runtime -- isolated CLI worker with no Effect runtime.
  if (process.platform !== "win32") await checkEmptiable(worktreePath);
  await fs.rename(worktreePath, aside);
  await fs.rm(aside, { recursive: true });
}
