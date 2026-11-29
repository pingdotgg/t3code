import { describe, expect, it } from "vite-plus/test";

import { cancelsNaming, diskChange, isSaveChord } from "./WorkflowDefinitionEditor.logic";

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

describe("isSaveChord", () => {
  const plain = {
    key: "s",
    code: "KeyS",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  };
  it.each([
    ["Cmd+S on macOS", { ...plain, metaKey: true }, true, true],
    ["Ctrl+S elsewhere", { ...plain, ctrlKey: true }, false, true],
    ["Ctrl+S on a non-Latin layout", { ...plain, key: "ы", ctrlKey: true }, false, true],
    ["Ctrl+S on macOS", { ...plain, ctrlKey: true }, true, false],
    ["Cmd+Shift+S", { ...plain, metaKey: true, shiftKey: true, key: "S" }, true, false],
    ["Ctrl+Alt+S", { ...plain, ctrlKey: true, altKey: true }, false, false],
    ["Cmd+Ctrl+S", { ...plain, metaKey: true, ctrlKey: true }, true, false],
  ])("%s", (_name, event, mac, expected) => {
    expect(isSaveChord(event, mac)).toBe(expected);
  });
});

describe("cancelsNaming", () => {
  it("leaves an Escape that cancels IME composition to the IME", () => {
    expect(cancelsNaming({ key: "Escape", isComposing: true, keyCode: 27 })).toBe(false);
    expect(cancelsNaming({ key: "Escape", isComposing: false, keyCode: 229 })).toBe(false);
  });

  it("drops the name on a plain Escape", () => {
    expect(cancelsNaming({ key: "Escape", isComposing: false, keyCode: 27 })).toBe(true);
    expect(cancelsNaming({ key: "r", isComposing: false, keyCode: 82 })).toBe(false);
  });
});
