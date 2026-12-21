import { describe, expect, it } from "vite-plus/test";
import { buildZipTree, flattenZipTree, zipFolderLabel, type ZipEntry } from "./zipTree.ts";

type MutableZipEntry = { -readonly [K in keyof ZipEntry]: ZipEntry[K] };

const file = (path: string): MutableZipEntry => ({
  path,
  name: path.split("/").at(-1) ?? path,
  isDirectory: false,
  sizeBytes: 12,
  mimeType: "text/plain",
  bytes: new Uint8Array(new ArrayBuffer(12)),
});

const dir = (path: string): MutableZipEntry => ({
  ...file(path),
  isDirectory: true,
  sizeBytes: 0,
  mimeType: "inode/directory",
  bytes: new Uint8Array(new ArrayBuffer(0)),
});

describe("zipTree", () => {
  it("compacts single-child folders and filters entries by path", () => {
    const tree = buildZipTree([file("a/b/c/readme.md"), file("a/b/c/data.csv"), file("top.txt")]);
    expect(tree[0]?.label).toBe("a/b/c");
    expect(tree[0]?.fileCount).toBe(2);
    expect(tree[1]?.label).toBe("top.txt");

    const all = flattenZipTree(tree, new Set(), "");
    expect(all.map((row) => row.node.path)).toEqual([
      "a/b/c",
      "a/b/c/data.csv",
      "a/b/c/readme.md",
      "top.txt",
    ]);

    const collapsed = flattenZipTree(tree, new Set(["a/b/c"]), "");
    expect(collapsed.map((row) => row.node.path)).toEqual(["a/b/c", "top.txt"]);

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

  it("caches frozen trees and invalidates on slot or entry mutations", () => {
    const first = file("first.txt");
    const middle = file("middle.txt");
    const last = file("last.txt");
    const entries: MutableZipEntry[] = [first, middle, last];

    const initial = buildZipTree(entries);
    expect(buildZipTree(entries)).toBe(initial);
    expect(Object.isFrozen(initial)).toBe(true);
    expect(Object.isFrozen(initial[0])).toBe(true);
    expect(Object.isFrozen(initial[0]?.children)).toBe(true);
    expect(() => {
      (initial as unknown as { push: (node: unknown) => void }).push(initial[0]);
    }).toThrow(TypeError);
    expect(() => {
      (initial[0] as unknown as { label: string }).label = "mutated";
    }).toThrow(TypeError);

    entries[1] = file("replaced.txt");
    const afterSlotReplace = buildZipTree(entries);
    expect(afterSlotReplace).not.toBe(initial);
    expect(afterSlotReplace.map((node) => node.path)).toEqual([
      "first.txt",
      "last.txt",
      "replaced.txt",
    ]);

    first.path = "renamed/file.txt";
    const afterPathMutation = buildZipTree(entries);
    expect(afterPathMutation).not.toBe(afterSlotReplace);
    expect(flattenZipTree(afterPathMutation, new Set(), "renamed").map((r) => r.node.path)).toEqual(
      ["renamed", "renamed/file.txt"],
    );
    expect(flattenZipTree(afterPathMutation, new Set(), "first")).toEqual([]);

    last.isDirectory = true;
    const afterDirMutation = buildZipTree(entries);
    expect(afterDirMutation).not.toBe(afterPathMutation);
    const mutatedDir = afterDirMutation.find((node) => node.path === "last.txt");
    expect(mutatedDir?.entry).toBeNull();
    expect(mutatedDir?.fileCount).toBe(0);
  });

  it("handles slash edge cases and same-name file and directory collisions", () => {
    const firstDup = file("dup");
    const tree = buildZipTree([
      file(""),
      file("/"),
      file("///"),
      file("a/"),
      file("//nested//leaf//"),
      firstDup,
      file("dup"),
      file("dup/inside.txt"),
    ]);

    expect(tree.map((node) => ({ path: node.path, isFile: node.entry !== null }))).toEqual([
      { path: "dup", isFile: false },
      { path: "nested", isFile: false },
      { path: "a", isFile: true },
      { path: "dup", isFile: true },
    ]);
    expect(tree[1]?.children[0]?.path).toBe("nested/leaf");
    expect(tree[1]?.children[0]?.entry).not.toBeNull();
    expect(tree[3]?.entry).toBe(firstDup);
    expect(Object.isFrozen(tree[1]?.children[0])).toBe(true);
    expect(Object.isFrozen(tree[1]?.children[0]?.children)).toBe(true);
  });

  it("keeps empty directories visible only when unfiltered and ignores directory-only matches", () => {
    const tree = buildZipTree([dir("empty-folder"), dir("docs/nested")]);
    expect(flattenZipTree(tree, new Set(), "").map((row) => row.node.path)).toEqual([
      "docs/nested",
      "empty-folder",
    ]);
    expect(flattenZipTree(tree, new Set(), "empty")).toEqual([]);
    expect(flattenZipTree(tree, new Set(), "docs")).toEqual([]);
  });

  it("expands collapsed folders while searching and restores collapse when cleared", () => {
    const tree = buildZipTree([file("alpha/beta/needle.ts"), file("alpha/beta/other.ts")]);
    const collapsed = new Set(["alpha/beta"]);

    expect(flattenZipTree(tree, collapsed, "").map((row) => row.node.path)).toEqual(["alpha/beta"]);
    expect(flattenZipTree(tree, collapsed, "needle").map((row) => row.node.path)).toEqual([
      "alpha/beta",
      "alpha/beta/needle.ts",
    ]);
    expect(flattenZipTree(tree, collapsed, "").map((row) => row.node.path)).toEqual(["alpha/beta"]);
  });
});
