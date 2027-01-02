import { assert, describe, it } from "@effect/vitest";

import { themeIdFromName, withInstalledThemeId } from "./CoreThemes.ts";

describe("themeIdFromName", () => {
  it("gives canonically equivalent names the same id", () => {
    assert.strictEqual(themeIdFromName("Café Noir"), themeIdFromName("Café Noir"));
    assert.strictEqual(themeIdFromName("デマ"), themeIdFromName("デマ"));
  });

  it("keeps names that differ only outside Latin script apart, as apps/web", () => {
    assert.strictEqual(themeIdFromName("Café Noir"), "caf-noir");
    assert.match(themeIdFromName("Tokyo 夜"), /^theme-[a-z0-9]+-tokyo$/);
    assert.notStrictEqual(themeIdFromName("Tokyo 夜"), themeIdFromName("Tokyo 朝"));
    assert.match(
      themeIdFromName("Tokyo Modern High Contrast Midnight Blue 夜 (1)"),
      /^[a-z0-9-]{1,48}(?<=-1)$/,
    );
  });

  it("an import still updates a theme installed under its name's earlier id, as apps/web", () => {
    const imported = { id: themeIdFromName("Tokyo 夜"), label: "Tokyo 夜" };
    const installed = { id: "tokyo", label: "Tokyo 夜" };
    assert.strictEqual(withInstalledThemeId(imported, [installed]).id, "tokyo");
    assert.strictEqual(
      withInstalledThemeId(imported, [{ id: "tokyo", label: "Tokyo 朝" }]),
      imported,
    );
    assert.strictEqual(withInstalledThemeId(imported, [installed, imported]), imported);
    const explicit = { id: "nightfall", label: "Tokyo 夜" };
    assert.strictEqual(withInstalledThemeId(explicit, [installed]), explicit);
  });
});
