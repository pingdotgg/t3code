import { describe, expect, it } from "vite-plus/test";

import { ancestorDirectories, buildFileTree, flattenFileTree } from "./fileTree.logic.ts";

describe("fileTree.logic", () => {
  it("sorts directories before files using natural case-insensitive order", () => {
    const tree = buildFileTree([
      { path: "README.md", kind: "file" },
      { path: "src", kind: "directory" },
      { path: "src/b.ts", kind: "file" },
      { path: "src/a.ts", kind: "file" },
      { path: "assets", kind: "directory" },
      { path: ".gitignore", kind: "file" },
    ]);

    expect(tree.map((node) => node.path)).toEqual(["assets", "src", ".gitignore", "README.md"]);
    expect(tree[1]?.children.map((node) => node.path)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("flattens only expanded directories when not searching and expands matches when searching", () => {
    const tree = buildFileTree([
      { path: "src", kind: "directory" },
      { path: "src/auth", kind: "directory" },
      { path: "src/auth/login.ts", kind: "file" },
      { path: "README.md", kind: "file" },
    ]);

    expect(
      flattenFileTree({ nodes: tree, expanded: new Set() }).map((item) => [
        item.node.path,
        item.depth,
      ]),
    ).toEqual([
      ["src", 0],
      ["README.md", 0],
    ]);

    expect(
      flattenFileTree({ nodes: tree, expanded: new Set(["src"]) }).map((item) => [
        item.node.path,
        item.depth,
      ]),
    ).toEqual([
      ["src", 0],
      ["src/auth", 1],
      ["README.md", 0],
    ]);

    expect(
      flattenFileTree({
        nodes: tree,
        expanded: new Set(),
        searchResultPaths: new Set(["src/auth/login.ts"]),
      }).map((item) => [item.node.path, item.depth]),
    ).toEqual([
      ["src", 0],
      ["src/auth", 1],
      ["src/auth/login.ts", 2],
    ]);
  });

  it("extracts ancestor directories for a nested path", () => {
    expect(ancestorDirectories("src/auth/login.ts")).toEqual(["src", "src/auth"]);
    expect(ancestorDirectories("README.md")).toEqual([]);
    expect(ancestorDirectories(null)).toEqual([]);
  });
});
