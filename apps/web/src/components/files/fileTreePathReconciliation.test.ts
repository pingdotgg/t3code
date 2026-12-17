import { describe, expect, it } from "vite-plus/test";

import { buildFileTreePathUpdates, shouldRebuildFileTree } from "./fileTreePathReconciliation";

const folder = (name: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${name}/entry-${index}`);

const decide = (previous: readonly string[], next: readonly string[]) =>
  shouldRebuildFileTree(previous, next, buildFileTreePathUpdates(previous, next));

describe("buildFileTreePathUpdates", () => {
  it("ignores a fresh copy but applies same-size renames", () => {
    const before = ["src/", "src/one.ts", "src/two.ts"];
    expect(buildFileTreePathUpdates(before, [...before])).toEqual([]);
    expect(buildFileTreePathUpdates(before, [...before.slice(0, 2), "src/new.ts"])).toEqual([
      { type: "remove", path: "src/two.ts" },
      { type: "add", path: "src/new.ts" },
    ]);
  });

  it("removes a folder once and skips the paths inside it", () => {
    expect(
      buildFileTreePathUpdates(["src/", "src/a/", "src/a/b/", "src/a/c.ts"], ["src/"]),
    ).toEqual([{ type: "remove", path: "src/a/", recursive: true }]);
  });

  it("adds parents before children and keeps input order within a depth", () => {
    expect(buildFileTreePathUpdates([], ["src/a/b.ts", "src/a/", "lib/", "src/"])).toEqual([
      { type: "add", path: "lib/" },
      { type: "add", path: "src/" },
      { type: "add", path: "src/a/" },
      { type: "add", path: "src/a/b.ts" },
    ]);
  });
});

describe("shouldRebuildFileTree", () => {
  it("rebuilds when many paths land in a folder that dominates the tree", () => {
    const existing = folder("big", 50_000);
    expect(decide(existing, [...existing, ...addTo("big", 301)])).toBe(true);
  });

  it("batches a few hundred paths into a small folder beside a large unrelated one", () => {
    const existing = folder("big", 50_000);
    expect(decide(existing, [...existing, ...folder("small", 301)])).toBe(false);
  });
});

function addTo(name: string, count: number) {
  return Array.from({ length: count }, (_, index) => `${name}/added-${index}`);
}
