import { describe, expect, it } from "vite-plus/test";

import { fileChangeInspectorPaths } from "./V2ItemInspector.logic";

describe("fileChangeInspectorPaths", () => {
  it("shows OpenCode 2's single modified patch like a single modify", () => {
    const modify = fileChangeInspectorPaths(
      { fileName: "a.ts", changes: [{ operation: "modify", path: "a.ts" }] },
      undefined,
    );
    const modified = fileChangeInspectorPaths(
      { fileName: "a.ts", changes: [{ operation: "modified", path: "a.ts" }] },
      undefined,
    );
    expect(modified).toEqual(modify);
  });
});
