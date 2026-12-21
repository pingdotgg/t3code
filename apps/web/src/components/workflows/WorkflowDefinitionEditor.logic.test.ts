import { describe, expect, it } from "vite-plus/test";

import { diskChange } from "./WorkflowDefinitionEditor.logic";

describe("diskChange", () => {
  it.each([
    [
      "a clean editor follows the file",
      { source: "B", baseline: "A", dirty: false, saving: null },
      "follow",
    ],
    [
      "edits over a change are stale",
      { source: "B", baseline: "A", dirty: true, saving: null },
      "stale",
    ],
    [
      "the save's own text is nothing",
      { source: "C", baseline: "A", dirty: true, saving: "C" },
      "ignore",
    ],
  ] as const)("%s", (_, input, expected) => {
    expect(diskChange(input)).toBe(expected);
  });
});
