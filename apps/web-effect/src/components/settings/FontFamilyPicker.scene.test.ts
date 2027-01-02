import { assert, describe, it } from "@effect/vitest";

import { fontPickerItems } from "./FontFamilyPicker.ts";

describe("FontFamilyPicker", () => {
  it("finds the default font by its displayed name, as apps/web (#54647)", () => {
    const families = ["Fira Code", "Inter", "JetBrains Mono"];
    assert.deepStrictEqual(fontPickerItems(families, "", "SF Pro", "default"), [
      "__default__",
      ...families,
    ]);
    assert.deepStrictEqual(fontPickerItems(families, "sf p", "SF Pro", "default"), ["__default__"]);
    assert.deepStrictEqual(fontPickerItems(families, "defa", "SF Pro", "default"), ["__default__"]);
    assert.deepStrictEqual(fontPickerItems(families, "mono", "SF Pro", "default"), [
      "JetBrains Mono",
    ]);
  });

  it("finds the default by its translated label typed without accents, as apps/web (#63632)", () => {
    assert.deepStrictEqual(fontPickerItems(["Inter"], "predeter", "SF Pro", "Prédéterminée"), [
      "__default__",
    ]);
  });

  it("finds an installed font typed without its accents, as apps/web (#64520)", () => {
    assert.deepStrictEqual(fontPickerItems(["Inter", "Crème Mono"], "creme", "SF Pro", "default"), [
      "Crème Mono",
    ]);
  });
});
