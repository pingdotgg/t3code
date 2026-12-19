import { HtmlScene } from "effect/ui/html/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { Root as ComboboxRoot } from "../../ui/Combobox.ts";
import { FontFamilyPicker, FontFamilyPickerEvents, fontPickerItems } from "./FontFamilyPicker.ts";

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

  it.effect("saves a picked family, and the default as empty", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FontFamilyPicker, {
        label: "Interface font family",
        defaultFamily: "SF Pro",
        selectedFamily: "",
        requireMonospace: false,
        initialOpen: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("fonts", { status: "granted", families: ["Inter"] })
        .childEmit(ComboboxRoot, "font-family", {
          _tag: "Picked",
          value: "Inter",
          reason: "item-press",
        })
        .emitted(FontFamilyPickerEvents.Picked({ family: "Inter" }))
        .childEmit(ComboboxRoot, "font-family", {
          _tag: "Picked",
          value: "__default__",
          reason: "item-press",
        })
        .emitted(FontFamilyPickerEvents.Picked({ family: "" }));
    }),
  );
});
