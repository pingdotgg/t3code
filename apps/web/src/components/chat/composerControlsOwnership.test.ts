import { describe, expect, it } from "vite-plus/test";

import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

const base = {
  shownInStrip: false,
  collapsed: false,
  measuredHiddenBlockCount: 0,
};

describe("resolveComposerControlsOwnership", () => {
  it("shows a labelled permissions chip when the bottom strip does not own permissions", () => {
    const result = resolveComposerControlsOwnership(base);
    expect(result).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      overflowShowsPermissions: false,
    });
  });

  it("hides the composer permissions chip when the bottom strip shows permissions", () => {
    const result = resolveComposerControlsOwnership({ ...base, shownInStrip: true });
    expect(result).toMatchObject({
      accessDisplay: "hidden",
      showModeBlock: false,
      overflowShowsPermissions: false,
    });
  });
});
