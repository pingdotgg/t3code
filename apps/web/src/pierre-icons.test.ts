import { assert, describe, it } from "vite-plus/test";

import { T3_PIERRE_ICONS, resolvePierreIconForEntry } from "./pierre-icons";

describe("Pierre file icons", () => {
  it("ships every custom icon referenced by the extended resolver", () => {
    const customIconNames = new Set(
      [
        ...Object.values(T3_PIERRE_ICONS.byFileName),
        ...Object.values(T3_PIERRE_ICONS.byFileExtension),
      ].filter((name) => name.startsWith("t3-")),
    );
    for (const iconName of customIconNames) {
      assert.include(T3_PIERRE_ICONS.spriteSheet, `id="${iconName}"`);
    }
  });

  it("resolves GEMINI.md to the custom Gemini icon", () => {
    assert.equal(resolvePierreIconForEntry("GEMINI.md", "file")?.name, "t3-file-icon-gemini");
    assert.equal(resolvePierreIconForEntry("docs/gemini.md", "file")?.name, "t3-file-icon-gemini");
  });
});
