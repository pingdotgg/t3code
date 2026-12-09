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

  it("highlights Hangul and voiced kana across NFC and NFD spellings", () => {
    const highlights = (path: string, query: string) => {
      const [match] = getProjectFilePickerMatches([{ kind: "file", path }], query);
      return [match?.nameMatchIndices, match?.pathMatchIndices];
    };

    assert.deepEqual(highlights("src/한글.ts".normalize("NFD"), "한글"), [
      [0, 1, 2, 3, 4, 5],
      [4, 5, 6, 7, 8, 9],
    ]);
    assert.deepEqual(highlights("src/한글.ts", "한글".normalize("NFD")), [
      [0, 1],
      [4, 5],
    ]);
    assert.deepEqual(highlights("src/かがみ.png".normalize("NFD"), "がみ"), [
      [1, 2, 3],
      [5, 6, 7],
    ]);
    assert.deepEqual(highlights("src/かがみ.png", "がみ"), [
      [1, 2],
      [5, 6],
    ]);
  });
});
