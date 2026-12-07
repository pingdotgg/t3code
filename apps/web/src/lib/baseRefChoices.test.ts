import { describe, expect, it } from "vite-plus/test";

import { buildBaseRefChoices, filterBaseRefChoices } from "./baseRefChoices";

describe("filterBaseRefChoices", () => {
  it("finds a Greek branch when the uppercase query prefix ends in sigma", () => {
    const choices = buildBaseRefChoices(
      [
        {
          name: "feature/ΟΣΑ",
          isRemote: false,
          current: false,
          isDefault: false,
          worktreePath: null,
        },
      ],
      [],
    );
    for (const query of ["feature/ΟΣ", "feature/οσ"]) {
      expect(filterBaseRefChoices(choices, query).map((choice) => choice.label)).toEqual([
        "feature/ΟΣΑ",
      ]);
    }
  });
});
