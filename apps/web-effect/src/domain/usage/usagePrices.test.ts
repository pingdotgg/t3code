import { expect, it } from "@effect/vitest";

import { emptyPriceRow, parseUsagePrice } from "./usagePrices.ts";

it("rejects positive prices too small to represent instead of saving them as free", () => {
  const row = {
    ...emptyPriceRow("row", "example-model"),
    inputCostPerMillionTokens: "2",
    outputCostPerMillionTokens: "1",
  };
  expect(parseUsagePrice({ ...row, cacheReadCostPerMillionTokens: "1e-324" })).toBeNull();
  expect(parseUsagePrice({ ...row, inputCostPerMillionTokens: "0,1e-400" })).toBeNull();
  for (const [raw, value] of [
    ["0e-324", 0],
    ["0.000e-999", 0],
    ["5e-324", 5e-324],
  ] as const) {
    expect(
      parseUsagePrice({ ...row, cacheReadCostPerMillionTokens: raw })
        ?.cacheReadCostPerMillionTokens,
    ).toBe(value);
  }
});
