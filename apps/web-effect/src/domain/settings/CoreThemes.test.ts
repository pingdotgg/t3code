import { assert, describe, it } from "@effect/vitest";

import { themeIdFromName } from "./CoreThemes.ts";

describe("themeIdFromName", () => {
  it("gives canonically equivalent names the same id", () => {
    assert.strictEqual(themeIdFromName("Café Noir"), themeIdFromName("Café Noir"));
    assert.strictEqual(themeIdFromName("デマ"), themeIdFromName("デマ"));
  });
});
