import { assert, it } from "@effect/vitest";

import { withChangedSubmodules } from "./changedSubmodules.ts";

const status = (files: ReadonlyArray<string>, extra: { fileCount?: number } = {}) => ({
  isRepo: true,
  hasPrimaryRemote: false,
  isDefaultRef: false,
  refName: null,
  hasWorkingTreeChanges: files.length > 0,
  workingTree: {
    files: files.map((path) => ({ path, insertions: 1, deletions: 0 })),
    filesDigest: "digest",
    insertions: files.length,
    deletions: 0,
    ...extra,
  },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
});

it("keeps the status when no submodule has hidden changes", () => {
  const clean = status([]);
  assert.strictEqual(withChangedSubmodules(clean, []), clean);
  const dirty = status(["library"]);
  assert.strictEqual(withChangedSubmodules(dirty, ["library"]), dirty);
});

it("lists hidden submodule changes first and counts them", () => {
  const result = withChangedSubmodules(status(["a.txt", "library"], { fileCount: 7 }), [
    "library",
    "vendor",
    "vendor/nested",
  ]);
  assert.isTrue(result.hasWorkingTreeChanges);
  assert.deepStrictEqual(
    result.workingTree.files.map((file) => file.path),
    ["vendor", "vendor/nested", "a.txt", "library"],
  );
  assert.strictEqual(result.workingTree.fileCount, 9);
  assert.notProperty(result.workingTree, "filesDigest");
});

it("marks a clean status as changed when only a hidden submodule changed", () => {
  const result = withChangedSubmodules(status([]), ["vendor"]);
  assert.isTrue(result.hasWorkingTreeChanges);
  assert.deepStrictEqual(result.workingTree.files, [
    { path: "vendor", insertions: 0, deletions: 0 },
  ]);
});
