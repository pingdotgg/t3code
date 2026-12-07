import { assert, it } from "@effect/vitest";

import { formatContextWindowTokens } from "./usageLogic.ts";

it("rounds exact half-step context token counts up in both units (#49207)", () => {
  assert.deepStrictEqual(
    [1_149, 1_150, 1_151, 9_950, 999_499, 999_500, 9_950_000].map((value) =>
      formatContextWindowTokens(value, "en"),
    ),
    ["1.1k", "1.2k", "1.2k", "10k", "999k", "1m", "10m"],
  );
});

it("writes context token counts with the formatting locale's decimal separator, as apps/web", () => {
  assert.deepStrictEqual(
    [1_150, 1_250_000].map((value) => formatContextWindowTokens(value, "de")),
    ["1,2k", "1,3m"],
  );
});
