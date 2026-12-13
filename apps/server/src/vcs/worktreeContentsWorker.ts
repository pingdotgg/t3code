// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { containsRepository, EDITOR_IGNORE_RULE, editorSaveContents } from "./worktreeEntries.ts";

// Move the entry itself, including junctions and files owned by a container.
// Ordinary rename can overwrite a save made after the last path check.
function bindExclusiveMove() {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- the standalone worker binds its own OS ABI before the Effect runtime loads.
  const platform = process.platform;
  try {
    // Single-executable builds load native packages from disk. Only rollback needs this one.
    const koffi = NodeModule.createRequire(import.meta.url)("koffi") as typeof import("koffi");
    if (platform === "win32") {
      const move = koffi.load("kernel32.dll").func("int __stdcall MoveFileW(str16, str16)");
      return (from: string, to: string) =>
        move(NodePath.toNamespacedPath(from), NodePath.toNamespacedPath(to)) !== 0;
    }
    const libc = koffi.load(null);
    if (platform === "darwin") {
      const move = libc.func("int renamex_np(str, str, uint)");
      return (from: string, to: string) => move(from, to, 4 /* RENAME_EXCL */) === 0;
    }
    if (platform === "linux") {
      const move = libc.func("int renameat2(int, str, int, str, uint)");
      const AT_FDCWD = -100;
      return (from: string, to: string) =>
        move(AT_FDCWD, from, AT_FDCWD, to, 1 /* RENAME_NOREPLACE */) === 0;
    }
  } catch {
    // A missing binding or an older libc can still restore regular files by hard link.
  }
  return undefined;
}

/**
 * Removes a worktree's folder, or leaves it as it was. Deleting in place cannot be undone when
 * it stops partway, so every file is first moved into a folder beside the worktree and each
 * emptied directory removed. A file that cannot move, or a directory a running process keeps
 * writing into, stops that. Rollback leaves any conflicting copies in the temporary folder.
 */
export async function removeWorktreeContents(
  worktreePath: string,
  verify: boolean,
  submodules: ReadonlyArray<string> = [],
) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs =
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  const registered = new Set(submodules.map((file) => NodePath.join(worktreePath, file)));
  const nested = new Error("Nested Git repository");
  const changed = new Error("Worktree changed");
  let collision = false;
  let restoreMove: ReturnType<typeof bindExclusiveMove>;
  let backup: string | undefined;
  const approve = async (aside: string) => {
    // A closed approval pipe must throw here, while the files can still be restored.
    fs.writeSync(1, aside.slice(-6) + "\n");
    for await (const reply of process.stdin) return String(reply) === "1";
    return false;
  };
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const moveTree = (from: string, to: string, restoring = false) => {
    // A directory may have been replaced by a symlink since its parent was read.
    const directory = fs.lstatSync(from);
    if (!directory.isDirectory()) throw changed;
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    if (!created && !fs.lstatSync(to).isDirectory()) throw changed;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    const contents = restoring ? "none" : editorSaveContents(NodePath.basename(from), entries);
    if (contents === "backup") {
      backup = from;
      throw changed;
    }
    // Git status cannot see checkouts inside ignored directories. Check only on the way out.
    if (
      verify &&
      !restoring &&
      from !== worktreePath &&
      !registered.has(from) &&
      containsRepository(entries, (entry) => entry.isFile())
    )
      throw nested;
    const keepRegistration = verify && !restoring && from === worktreePath;
    // Move `.git` out last and restore it first, so a stopped move still has its registration.
    entries.sort(
      (a, b) => (Number(a.name === ".git") - Number(b.name === ".git")) * (restoring ? -1 : 1),
    );
    for (const entry of entries) {
      // Keep the registration in place while the parent inspects the moved files.
      if (keepRegistration && entry.name === ".git") continue;
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      if (entry.isDirectory()) {
        const existing = restoring && fs.lstatSync(target, { throwIfNoEntry: false });
        if (existing && !existing.isDirectory()) collision = true;
        else moveTree(source, target, restoring);
      } else if (restoring) {
        if (restoreMove?.(source, target)) continue;
        // link() can follow symlinks on macOS. Leave anything we cannot restore safely aside.
        if (!entry.isFile()) {
          collision = true;
          continue;
        }
        try {
          fs.linkSync(source, target);
          fs.unlinkSync(source);
        } catch {
          collision = true;
        }
      } else fs.renameSync(source, target);
    }
    if (contents === "marker") {
      // Check the actual file we moved, in case it was replaced during the move.
      const marker = NodePath.join(to, ".gitignore");
      const stat = fs.lstatSync(marker);
      if (
        !stat.isFile() ||
        stat.size !== EDITOR_IGNORE_RULE.length ||
        fs.readFileSync(marker, "utf8") !== EDITOR_IGNORE_RULE
      ) {
        backup = from;
        throw changed;
      }
    }
    if (created) fs.chmodSync(to, directory.mode);
    if (!keepRegistration && !collision) fs.rmdirSync(from);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const aside = fs.mkdtempSync(`${worktreePath}.removing-`);
  try {
    moveTree(worktreePath, aside);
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
      restoreMove = bindExclusiveMove();
      moveTree(aside, worktreePath, true);
      if (collision) return { aside };
    } catch {
      return { aside };
    }
    if (backup) return { backup };
    if (cause === nested) return "nested";
    if (cause === changed) return "changed";
    throw cause;
  }
  fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
}
