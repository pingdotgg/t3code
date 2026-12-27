import { describe, expect, it } from "vite-plus/test";
import { buildZipTree, flattenZipTree, zipFolderLabel, type ZipEntry } from "./zipTree.ts";

const file = (path: string): ZipEntry => ({
  path,
  name: path.split("/").at(-1) ?? path,
  isDirectory: false,
  sizeBytes: 12,
  mimeType: "text/plain",
  bytes: new Uint8Array(new ArrayBuffer(12)),
});

describe("zipTree", () => {
  it("compacts single-child folders and filters entries by path", () => {
    const entries = [
      file("a/b/c/readme.md"),
      file("a/b/c/data.csv"),
      file("docs/guide.md"),
      file("top.txt"),
    ];
    const tree = buildZipTree(entries);
    expect(buildZipTree(entries)).toBe(tree);
    expect(tree[0]?.label).toBe("a/b/c");
    expect(tree[0]?.fileCount).toBe(2);
    expect(tree[2]?.label).toBe("top.txt");

    const all = flattenZipTree(tree, new Set(), "");
    expect(all.map((row) => row.node.path)).toEqual([
      "a/b/c",
      "a/b/c/data.csv",
      "a/b/c/readme.md",
      "docs",
      "docs/guide.md",
      "top.txt",
    ]);

    const collapsed = flattenZipTree(tree, new Set(["a/b/c"]), "");
    expect(collapsed.map((row) => row.node.path)).toEqual([
      "a/b/c",
      "docs",
      "docs/guide.md",
      "top.txt",
    ]);

    const filtered = flattenZipTree(tree, new Set(["a/b/c"]), "csv");
    expect(filtered.map((row) => row.node.path)).toEqual(["a/b/c", "a/b/c/data.csv"]);

    expect(zipFolderLabel("a/b/c/d")).toEqual({ prefix: "a/…/c/", name: "d" });
  });

  it("matches accented paths from unaccented queries", () => {
    const tree = buildZipTree([file("Résumé.pdf"), file("notes.txt")]);
    expect(flattenZipTree(tree, new Set(), "resume").map((row) => row.node.label)).toEqual([
      "Résumé.pdf",
    ]);
  });
});
