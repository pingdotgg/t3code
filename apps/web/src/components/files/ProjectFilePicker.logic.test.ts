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

  it("highlights contiguous matches ahead of scattered subsequences", () => {
    assert.deepEqual(
      getProjectFilePickerMatches([{ kind: "file", path: "src/button.tsx" }], "ts"),
      [
        {
          name: "button.tsx",
          nameMatchIndices: [7, 8],
          path: "src/button.tsx",
          pathMatchIndices: [11, 12],
        },
      ],
    );
    assert.deepEqual(
      getProjectFilePickerMatches([{ kind: "file", path: "src/café_et.ts" }], "et"),
      [
        {
          name: "café_et.ts",
          nameMatchIndices: [5, 6],
          path: "src/café_et.ts",
          pathMatchIndices: [9, 10],
        },
      ],
    );
    assert.deepEqual(
      getProjectFilePickerMatches([{ kind: "file", path: "src/café-cafe.ts" }], "café")[0]
        ?.nameMatchIndices,
      [0, 1, 2, 3],
    );
  });
});
