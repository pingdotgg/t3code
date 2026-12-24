// @effect-diagnostics nodeBuiltinImport:off - the worker runs on plain Node built-ins.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

const canMount =
  NodeChildProcess.spawnSync("unshare", ["-Urm", "mount", "--bind", "/tmp", "/tmp"]).status === 0;

describe("removeRebuildableFolders", () => {
  it.skipIf(!canMount)("keeps what a bind mount inside an installed package folder shows", () => {
    const dir = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-rebuildable-mount-")),
    );
    try {
      const source = NodePath.join(dir, "source");
      const folder = NodePath.join(dir, "worktree", "node_modules");
      const mounted = NodePath.join(folder, "@scope", "pkg");
      NodeFS.mkdirSync(source);
      NodeFS.mkdirSync(mounted, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(folder, "other"));
      NodeFS.writeFileSync(NodePath.join(source, "work.txt"), "unsaved");

      const script = `import { removeRebuildableFolders } from ${JSON.stringify(
        new URL("./worktreeContentsWorker.ts", import.meta.url).href,
      )}; removeRebuildableFolders([${JSON.stringify(folder)}]);`;
      const result = NodeChildProcess.spawnSync(
        "unshare",
        [
          "-Urm",
          "sh",
          "-c",
          'mount --bind "$1" "$2" && exec "$3" --input-type=module -e "$4"',
          "sh",
          source,
          mounted,
          process.execPath,
          script,
        ],
        { encoding: "utf8" },
      );

      expect(result.stderr).toContain("is a mount point");
      expect(NodeFS.readdirSync(source)).toEqual(["work.txt"]);
      expect(NodeFS.readdirSync(folder).toSorted()).toEqual(["@scope", "other"]);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
