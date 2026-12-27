import { describe, expect, it } from "vite-plus/test";
import type { GitHistoryFile, GitHistoryRef } from "@t3tools/contracts";
import {
  buildChangedFileTree,
  buildHierarchicalRefTree,
  collectAllFolderIds,
  resolveFolderCheckState,
  toggleSelectedPaths,
} from "./fileTreeModel";

describe("fileTreeModel", () => {
  it("compacts single-child folder chains and preserves descendant file paths", () => {
    const files: GitHistoryFile[] = [
      { path: "apps/web/src/components/Button.tsx", oldPath: null, status: "M" },
      { path: "apps/web/src/components/Input.tsx", oldPath: null, status: "A" },
      { path: "README.md", oldPath: null, status: "M" },
    ];
    const tree = buildChangedFileTree(files);
    expect(tree).toHaveLength(2);
    const folder = tree[0]!;
    expect(folder.kind).toBe("folder");
    if (folder.kind === "folder") {
      expect(folder.label).toBe("apps/web/src/components");
      expect(folder.filePaths).toEqual([
        "apps/web/src/components/Button.tsx",
        "apps/web/src/components/Input.tsx",
      ]);
    }
    expect(collectAllFolderIds(tree)).toEqual(["apps/web/src/components"]);
  });

  it("computes tri-state folder selection and batch toggles paths", () => {
    const paths = ["src/a.ts", "src/b.ts"];
    expect(resolveFolderCheckState(paths, new Set())).toBe("unchecked");
    expect(resolveFolderCheckState(paths, new Set(["src/a.ts"]))).toBe("indeterminate");
    expect(resolveFolderCheckState(paths, new Set(paths))).toBe("checked");

    const checked = toggleSelectedPaths(new Set(["other.ts"]), paths, true);
    expect([...checked].toSorted()).toEqual(["other.ts", "src/a.ts", "src/b.ts"]);
    const unchecked = toggleSelectedPaths(checked, paths, false);
    expect([...unchecked]).toEqual(["other.ts"]);
  });

  it("groups remote and local branches hierarchically by slash prefixes", () => {
    const refs: GitHistoryRef[] = [
      { name: "refs/heads/main", sha: "1".repeat(40), kind: "local", upstream: "origin/main" },
      { name: "refs/heads/feat/git-ui", sha: "2".repeat(40), kind: "local" },
      { name: "refs/remotes/origin/main", sha: "1".repeat(40), kind: "remote" },
      { name: "refs/remotes/origin/feat/git-ui", sha: "2".repeat(40), kind: "remote" },
    ];

    const localTree = buildHierarchicalRefTree(refs, "local", "main", "");
    expect(localTree).toHaveLength(2);
    expect(localTree[0]?.kind).toBe("folder");
    expect(localTree[1]?.kind).toBe("ref");
    if (localTree[1]?.kind === "ref") {
      expect(localTree[1].isCurrent).toBe(true);
    }

    const remoteFiltered = buildHierarchicalRefTree(refs, "remote", "main", "git-ui");
    expect(remoteFiltered).toHaveLength(1);
    expect(remoteFiltered[0]?.label).toBe("origin");
  });
});
