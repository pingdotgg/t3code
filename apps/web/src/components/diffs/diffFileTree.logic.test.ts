import { describe, expect, it } from "vite-plus/test";

import {
  buildDiffFileTreeUpdates,
  collectDirectoryPaths,
  diffFileTreeModel,
} from "./diffFileTree.logic";

describe("buildDiffFileTreeUpdates", () => {
  it("adds a new file's directories before the file", () => {
    expect(buildDiffFileTreeUpdates(["README.md"], ["README.md", "src/lib/a.ts"])).toEqual([
      { type: "add", path: "src/" },
      { type: "add", path: "src/lib/" },
      { type: "add", path: "src/lib/a.ts" },
    ]);
  });

  it("removes a gone file's directories after the file, deepest first", () => {
    expect(buildDiffFileTreeUpdates(["README.md", "src/lib/a.ts"], ["README.md"])).toEqual([
      { type: "remove", path: "src/lib/a.ts" },
      { type: "remove", path: "src/lib/", recursive: true },
      { type: "remove", path: "src/", recursive: true },
    ]);
  });
});

describe("collectDirectoryPaths", () => {
  it("lists each parent directory once, in first-seen order", () => {
    expect(collectDirectoryPaths(["README.md", "src/lib/a.ts", "src/b.ts", "docs/x.md"])).toEqual([
      "src/",
      "src/lib/",
      "docs/",
    ]);
  });

  it("preserves exact order across repeated, interleaved, and edge-case slashes", () => {
    expect(
      collectDirectoryPaths([
        "",
        "README.md",
        "src/lib/a.ts",
        "src/lib/b.ts",
        "src/c.ts",
        "src/lib/deep/d.ts",
        "/root.ts",
        "a//b/c.ts",
        "a//b/d.ts",
        "docs/",
        "src/lib/deep/e.ts",
        "src/other/f.ts",
      ]),
    ).toEqual([
      "src/",
      "src/lib/",
      "src/lib/deep/",
      "/",
      "a/",
      "a//",
      "a//b/",
      "docs/",
      "src/other/",
    ]);
  });
});

describe("diffFileTreeModel", () => {
  it("keeps conflict-free paths as they are", () => {
    const paths = ["src/a.ts", "README.md"];
    expect(diffFileTreeModel(paths).paths).toBe(paths);
  });

  it("aliases a file that shares a directory's path away from names in other directories", () => {
    const model = diffFileTreeModel(["docs", "docs/a.md", "lib/DOCS\u200b"]);
    expect(model.paths[0]).toBe("docs\u200b\u200b");
    expect(model.selectionPath("docs\u200b\u200b")).toBe("docs");
  });
});
