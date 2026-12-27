// oxlint-disable effecttsgo/node-builtin-import -- tests drive worktreeContentsWorker synchronously with node:fs spies
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, describe, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { removeRebuildableFolders } from "./worktreeContentsWorker.ts";

const tempDirs: string[] = [];

function makeWorktreeDir(): string {
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-rebuildable-enospc-")),
  );
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relativePath: string, content = "content\n"): string {
  const fullPath = NodePath.join(root, relativePath);
  NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
  NodeFS.writeFileSync(fullPath, content);
  return fullPath;
}

function enospcError(): NodeJS.ErrnoException {
  return Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("removeRebuildableFolders", () => {
  it("removes rebuildable folders on a disk with no room for a new folder", () => {
    const worktree = makeWorktreeDir();
    const nodeModules = NodePath.join(worktree, "node_modules");
    const files = ["pkg/index.js", "pkg/package.json", "CACHEDIR.TAG"];
    for (const file of files) writeFile(nodeModules, file);
    writeFile(worktree, "README.md", "keep\n");
    NodeFS.mkdirSync(NodePath.join(nodeModules, ".bin"), { recursive: true });
    NodeFS.symlinkSync("../pkg/index.js", NodePath.join(nodeModules, ".bin", "tool"));

    const fs = process.getBuiltinModule("node:fs");
    const { mkdtempSync } = fs;
    vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix) => {
      if (files.every((file) => fs.existsSync(NodePath.join(nodeModules, file)))) {
        throw enospcError();
      }
      return mkdtempSync(prefix);
    });

    removeRebuildableFolders([nodeModules]);

    assert.isFalse(NodeFS.existsSync(nodeModules));
    assert.deepEqual(NodeFS.readdirSync(worktree), ["README.md"]);
  });

  it("removes rebuildable folders when staging runs out of space mid-move", () => {
    const worktree = makeWorktreeDir();
    const nodeModules = NodePath.join(worktree, "node_modules");
    writeFile(nodeModules, "a.js");
    writeFile(nodeModules, "b.js");
    writeFile(nodeModules, "sub/c.js");
    writeFile(worktree, "README.md", "keep\n");

    const fs = process.getBuiltinModule("node:fs");
    const { renameSync } = fs;
    let moves = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      moves += 1;
      if (moves === 2) throw enospcError();
      return renameSync(from, to);
    });

    removeRebuildableFolders([nodeModules]);

    assert.isFalse(NodeFS.existsSync(nodeModules));
    assert.deepEqual(NodeFS.readdirSync(worktree), ["README.md"]);
  });

  it.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "keeps every folder intact when the disk is full and an entry cannot be deleted",
    () => {
      const worktree = makeWorktreeDir();
      const dist = NodePath.join(worktree, "dist");
      const nodeModules = NodePath.join(worktree, "node_modules");
      writeFile(dist, "bundle.js");
      writeFile(nodeModules, "a.js");
      writeFile(nodeModules, "locked/file.js");
      const locked = NodePath.join(nodeModules, "locked");
      NodeFS.chmodSync(locked, 0o555);

      const fs = process.getBuiltinModule("node:fs");
      const { mkdtempSync } = fs;
      vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix) => {
        if (String(prefix).startsWith(nodeModules)) throw enospcError();
        return mkdtempSync(prefix);
      });

      try {
        assert.throws(() => removeRebuildableFolders([dist, nodeModules]), /EACCES/);
      } finally {
        NodeFS.chmodSync(locked, 0o755);
      }

      assert.deepEqual(NodeFS.readdirSync(dist), ["bundle.js"]);
      assert.isTrue(NodeFS.existsSync(NodePath.join(nodeModules, "a.js")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(nodeModules, "locked", "file.js")));
    },
  );

  it("refuses to delete a rebuildable folder containing a Git repository on a full disk", () => {
    const worktree = makeWorktreeDir();
    const nodeModules = NodePath.join(worktree, "node_modules");
    writeFile(nodeModules, "a.js");
    writeFile(nodeModules, "nested/.git/HEAD", "ref: refs/heads/main\n");

    const fs = process.getBuiltinModule("node:fs");
    vi.spyOn(fs, "mkdtempSync").mockImplementation(() => {
      throw enospcError();
    });

    assert.throws(() => removeRebuildableFolders([nodeModules]), /Git repository/);
    assert.isTrue(NodeFS.existsSync(NodePath.join(nodeModules, "a.js")));
    assert.isTrue(NodeFS.existsSync(NodePath.join(nodeModules, "nested", ".git", "HEAD")));
  });

  it("refuses to stage or delete a rebuildable folder that is a mount point", () => {
    const worktree = makeWorktreeDir();
    const nodeModules = NodePath.join(worktree, "node_modules");
    writeFile(nodeModules, "pkg/index.js");

    const fs = process.getBuiltinModule("node:fs");
    const { existsSync, readFileSync } = fs;
    vi.spyOn(fs, "existsSync").mockImplementation((path) =>
      path === "/proc/self/mountinfo" ? true : existsSync(path),
    );
    vi.spyOn(fs, "readFileSync").mockImplementation(((
      path: NodeFS.PathOrFileDescriptor,
      ...rest: unknown[]
    ) =>
      path === "/proc/self/mountinfo"
        ? `42 1 0:42 / ${nodeModules} rw,relatime - tmpfs tmpfs rw\n`
        : (readFileSync as (...args: unknown[]) => unknown)(path, ...rest)) as typeof readFileSync);

    assert.throws(() => removeRebuildableFolders([nodeModules]), /is a mount point/);
    assert.isTrue(NodeFS.existsSync(NodePath.join(nodeModules, "pkg", "index.js")));
  });
});
