// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Deletes a worktree folder all or nothing: a folder it cannot empty refuses before anything
 * is deleted, and the worktree moves aside in one rename first, so files written into its path
 * meanwhile stay out of the delete. A delete that still fails moves it back with its `.git` file.
 */
export async function removeWorktreeFolder(worktreePath: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const nodeFs =
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  const fs = nodeFs.promises;
  // Unlinking needs write access to the parent folder. Windows ignores that bit on folders,
  // but refuses to rename a folder with a file open in it.
  const checkEmptiable = async (folder: string): Promise<void> => {
    await fs.access(folder, nodeFs.constants.W_OK | nodeFs.constants.X_OK);
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) await checkEmptiable(NodePath.join(folder, entry.name));
    }
  };
  // oxlint-disable-next-line t3code/no-global-process-runtime -- isolated CLI worker with no Effect runtime.
  if (process.platform !== "win32") await checkEmptiable(worktreePath);
  const aside = `${worktreePath}.removing-${NodeCrypto.randomBytes(4).toString("hex")}`;
  await fs.rename(worktreePath, aside);
  try {
    for (const name of await fs.readdir(aside)) {
      if (name !== ".git") await fs.rm(NodePath.join(aside, name), { recursive: true });
    }
    await fs.rm(aside, { recursive: true });
  } catch (error) {
    await fs.rename(aside, worktreePath).catch(() => {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${reason}; its remaining files are in '${aside}'`, { cause: error });
    });
    throw error;
  }
}
