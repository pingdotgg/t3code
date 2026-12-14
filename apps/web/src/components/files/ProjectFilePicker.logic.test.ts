import { assert, describe, it } from "vite-plus/test";

import { getProjectFilePickerMatches } from "./ProjectFilePicker.logic";

function pathsForQuery(entries: Parameters<typeof getProjectFilePickerMatches>[0], query: string) {
  return getProjectFilePickerMatches(entries, query).map(({ name, path }) => ({ name, path }));
}

describe("getProjectFilePickerMatches", () => {
  it("matches ordered characters while allowing skipped characters", () => {
    const fuzzyEntries = [
      { kind: "file", path: "src/TestFlags.tsx" },
      { kind: "file", path: "src/SubtestFlow.tsx" },
      { kind: "file", path: "src/useSubtestFlags.ts" },
      {
        kind: "file",
        path: "src/useSubtestFlags/useTabActivity.ts",
      },
    ] as const;

    assert.deepEqual(
      pathsForQuery(fuzzyEntries, "testf").map(({ name }) => name),
      ["TestFlags.tsx", "SubtestFlow.tsx", "useSubtestFlags.ts", "useTabActivity.ts"],
    );
    assert.deepEqual(getProjectFilePickerMatches(fuzzyEntries, "tsfl")[0], {
      name: "TestFlags.tsx",
      nameMatchIndices: [0, 2, 4, 5],
      path: "src/TestFlags.tsx",
      pathMatchIndices: [4, 6, 8, 9],
    });
  });

  it("matches Greek final and medial sigma interchangeably", () => {
    const [match] = getProjectFilePickerMatches(
      [{ kind: "file", path: "docs/ΟΔΟΣ-1.md" }] as const,
      "οδοσ",
    );
    assert.deepEqual(match?.nameMatchIndices, [0, 1, 2, 3]);
    assert.deepEqual(match?.pathMatchIndices, [5, 6, 7, 8]);

    const [medial] = getProjectFilePickerMatches(
      [{ kind: "file", path: "ΣΟΣΑ.md" }] as const,
      "ςος",
    );
    assert.deepEqual(medial?.nameMatchIndices, [0, 1, 2]);
  });
});
