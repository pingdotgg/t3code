import { describe, expect, it } from "vite-plus/test";

import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

const base = {
  permissionsShownInStrip: false,
  collapsed: false,
  measuredHiddenBlockCount: 0,
};

describe("resolveComposerControlsOwnership", () => {
  it("shows a labelled chip that owns composer.mode in an existing thread", () => {
    const result = resolveComposerControlsOwnership(base);
    expect(result).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      overflowShowsPermissions: false,
    });
    expect(
      resolveComposerControlsOwnership({ ...base, measuredHiddenBlockCount: 1 })
        .overflowShowsPermissions,
    ).toBe(true);
    expect(
      resolveComposerControlsOwnership({ ...base, permissionsShownInStrip: true }),
    ).toMatchObject({
      showModeBlock: false,
      overflowShowsPermissions: false,
    });
  });
});
