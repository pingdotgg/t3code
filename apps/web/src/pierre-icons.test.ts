import { assert, describe, it } from "vite-plus/test";

import {
  resolvePierreIconForEntry,
  syntheticFileNameForLanguageId,
  T3_PIERRE_ICONS,
} from "./pierre-icons";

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

  it.each([
    ["c++", "cpp"],
    ["c#", "cs"],
    ["golang", "go"],
    ["objc", "m"],
    ["objective-c", "m"],
    ["pwsh", "ps1"],
    ["console", "sh"],
    ["text", "txt"],
  ])("gives a %s code block the icon of .%s files", (language, extension) => {
    const icon = resolvePierreIconForEntry(syntheticFileNameForLanguageId(language), "file");
    assert.notEqual(icon?.token, "default");
    assert.deepEqual(icon, resolvePierreIconForEntry(`file.${extension}`, "file"));
  });

  it("gives a docker code block the Dockerfile icon", () => {
    assert.deepEqual(
      resolvePierreIconForEntry(syntheticFileNameForLanguageId("docker"), "file"),
      resolvePierreIconForEntry("Dockerfile", "file"),
    );
  });
});
