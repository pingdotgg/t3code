// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Removes a worktree's folder, or leaves it as it was. Deleting in place cannot be undone when
 * it stops partway, so every file is first moved into a folder beside the worktree and each
 * emptied directory removed. A file that cannot move, or a directory a running process keeps
 * writing into, stops that. Rollback leaves any conflicting copies in the temporary folder.
 */
export async function removeWorktreeContents(worktreePath: string, verify: boolean) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs =
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  const nested = new Error("Nested Git repository");
  const changed = new Error("Worktree changed");
  let collision = false;
  const approve = async (aside: string) => {
    process.stdout.write(aside.slice(-6) + "\n");
    for await (const reply of process.stdin) return String(reply) === "1";
    return false;
  };
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const moveTree = (from: string, to: string, checkNested = false) => {
    const { mode } = fs.statSync(from);
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // Git status cannot see checkouts inside ignored directories. Check only on the way out.
    if (checkNested && from !== worktreePath) {
      const has = (name: string) => entries.some((entry) => entry.name.toLowerCase() === name);
      if (has(".git") || (has("head") && has("objects") && has("refs"))) throw nested;
    }
    const restoring = verify && !checkNested;
    const keepRegistration = checkNested && from === worktreePath;
    // Move `.git` out last and restore it first, so a stopped move still has its registration.
    entries.sort(
      (a, b) => (Number(a.name === ".git") - Number(b.name === ".git")) * (restoring ? -1 : 1),
    );
    for (const entry of entries) {
      // Keep the registration in place while the parent inspects the moved files.
      if (keepRegistration && entry.name === ".git") continue;
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      if (restoring) {
        const existing = fs.lstatSync(target, { throwIfNoEntry: false });
        // An editor may have recreated a moved file. Keep both versions.
        if (existing && !(entry.isDirectory() && existing.isDirectory())) {
          collision = true;
          continue;
        }
      }
      if (entry.isDirectory()) moveTree(source, target, checkNested);
      else fs.renameSync(source, target);
    }
    if (created) fs.chmodSync(to, mode);
    if (!keepRegistration && !collision) fs.rmdirSync(from);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const aside = fs.mkdtempSync(`${worktreePath}.removing-`);
  try {
    moveTree(worktreePath, aside, verify);
    if (verify) {
      if (!(await approve(aside)) || fs.readdirSync(worktreePath).some((name) => name !== ".git"))
        throw changed;
      const git = NodePath.join(worktreePath, ".git");
      if (!fs.lstatSync(git).isFile()) throw changed;
      fs.renameSync(git, NodePath.join(aside, ".git"));
      fs.rmdirSync(worktreePath);
    }
  } catch (cause) {
    try {
      moveTree(aside, worktreePath);
      if (collision) return { aside };
    } catch (restoreCause) {
      if (verify) return { aside };
      // oxlint-disable-next-line eslint/preserve-caught-error -- the AggregateError below carries both this error and the original
      throw new Error(`could not put back the files moved to '${aside}'`, {
        cause: new AggregateError([cause, restoreCause]),
      });
    }
    if (cause === nested) return "nested";
    if (cause === changed) return "changed";
    throw cause;
  }
  fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
}
