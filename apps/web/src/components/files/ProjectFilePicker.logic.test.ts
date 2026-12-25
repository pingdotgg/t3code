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

  it("highlights whole Sinhala, Burmese, Thai, and Lao grapheme clusters", () => {
    const entries = [
      { kind: "file", path: "ශ්\u200dරී.md" },
      { kind: "file", path: "ပါ.md" },
      { kind: "file", path: "ค\u0e4d\u0e32.md" },
      { kind: "file", path: "ຄ\u0ecd\u0eb2.md" },
    ] as const;

    assert.deepEqual(getProjectFilePickerMatches(entries, "ශ")[0]?.nameMatchIndices, [0, 1, 2, 3, 4]);
    assert.deepEqual(getProjectFilePickerMatches(entries, "ပ")[0]?.nameMatchIndices, [0, 1]);
    assert.deepEqual(getProjectFilePickerMatches(entries, "ค")[0]?.nameMatchIndices, [0, 1, 2]);
    assert.deepEqual(getProjectFilePickerMatches(entries, "ຄ")[0]?.nameMatchIndices, [0, 1, 2]);
  });
});
