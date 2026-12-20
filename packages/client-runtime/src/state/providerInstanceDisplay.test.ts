import { assert, it } from "@effect/vitest";

import { providerInstanceGlyphs, providerInstanceInitials } from "./providerInstanceDisplay.ts";

it("a custom endpoint's initials keep a flag or a joined emoji whole, as apps/web (#50979)", () => {
  const cases: ReadonlyArray<readonly [string, Array<string>]> = [
    ["🇯🇵 Tokyo", ["🇯🇵", "T"]],
    ["👨‍👩‍👧 Home", ["👨‍👩‍👧", "H"]],
  ];
  for (const [label, glyphs] of cases) {
    assert.deepStrictEqual(providerInstanceGlyphs(providerInstanceInitials(label)), glyphs);
  }
});
