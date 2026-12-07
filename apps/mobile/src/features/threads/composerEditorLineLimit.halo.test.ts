import { describe, expect, it } from "vite-plus/test";

import { resolveComposerEditorLineLimit } from "./composerEditorLineLimit.halo";

describe("resolveComposerEditorLineLimit", () => {
  it("shows up to three lines of a draft while the keyboard is closed", () => {
    expect(resolveComposerEditorLineLimit(false, 8)).toBe(3);
    expect(resolveComposerEditorLineLimit(false, 4)).toBe(3);
  });

  it("never grows a closed composer past the open one on short viewports", () => {
    expect(resolveComposerEditorLineLimit(false, 2)).toBe(2);
  });

  it("uses the viewport's full line limit while focused", () => {
    expect(resolveComposerEditorLineLimit(true, 8)).toBe(8);
    expect(resolveComposerEditorLineLimit(true, 2)).toBe(2);
  });
});
