import { assert, it } from "@effect/vitest";

import { contextChipVariables, standardPaintedThemeColors } from "./contextChips.ts";
import { STANDARD_CONTEXT_CHIP_VARIABLES } from "./standardContextChips.ts";

it("the precomputed standard chip colours match the solved ones", () => {
  for (const appearance of ["light", "dark"] as const) {
    assert.deepStrictEqual(
      STANDARD_CONTEXT_CHIP_VARIABLES[appearance],
      contextChipVariables(standardPaintedThemeColors(appearance)),
    );
  }
});
