import { expect, it } from "vite-plus/test";

import { fileChangeInspectorPaths } from "./V2ItemInspector.logic";

it("shows one absolute path for a routine edit", () => {
  const item = {
    fileName: "/repo/src/edited.ts",
    changes: [{ operation: "update", path: "src/edited.ts" }],
  };
  expect(fileChangeInspectorPaths(item, "/repo")).toEqual({
    filePath: "/repo/src/edited.ts",
    lines: [],
  });
  expect(fileChangeInspectorPaths({ fileName: "src/edited.ts" }, "D:\\repo")).toEqual({
    filePath: "D:\\repo\\src\\edited.ts",
    lines: [],
  });
});

it("shows the absolute paths on both sides of a rename", () => {
  const item = {
    fileName: "/repo/src/new-name.ts",
    changes: [{ operation: "update", path: "/repo/src/new-name.ts", oldPath: "src/old-name.ts" }],
  };
  expect(fileChangeInspectorPaths(item, "/repo").lines.map(({ text }) => text)).toEqual([
    "update /repo/src/old-name.ts → /repo/src/new-name.ts",
  ]);
});
