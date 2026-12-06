import { assert, describe, it } from "vite-plus/test";

import { basenameOfPath, T3_PIERRE_ICONS } from "./pierre-icons";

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
});

describe("basenameOfPath", () => {
  it("returns the last segment of an absolute Windows path", () => {
    assert.equal(basenameOfPath("D:\\projects\\b"), "b");
    assert.equal(basenameOfPath("C:\\Users\\me\\notes.txt"), "notes.txt");
  });
});
