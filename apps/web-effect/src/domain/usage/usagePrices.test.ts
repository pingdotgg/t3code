import { expect, it } from "@effect/vitest";

import { mSource } from "gt-i18n";

import {
  emptyPriceRow,
  mergedPriceRows,
  parseUsagePrice,
  usagePriceRowErrors,
} from "./usagePrices.ts";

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

it("clearing a rate on a shared row passes mapped environments, and typing one does not, as apps/web (#61376)", () => {
  const price = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 4 };
  const targets = [
    {
      label: "a",
      unavailable: null,
      prices: { example: { ...price, cacheReadCostPerMillionTokens: 1 } },
      aliases: {},
    },
    { label: "b", unavailable: null, prices: {}, aliases: {} },
    { label: "c", unavailable: null, prices: {}, aliases: { example: "other-model" } },
  ];
  const [row] = mergedPriceRows(targets);
  if (row === undefined) throw new Error("missing row");
  const edit = (value: string, base = row) => ({
    ...base,
    cacheReadCostPerMillionTokens: value,
    mixed: base.mixed.filter((key) => key !== "cacheReadCostPerMillionTokens"),
  });
  expect(usagePriceRowErrors([edit("")], targets, mSource).errors).toEqual(new Map());
  const pricedAndMapped = [targets[0]!, targets[2]!];
  const [shared] = mergedPriceRows(pricedAndMapped);
  if (shared === undefined) throw new Error("missing row");
  expect(
    usagePriceRowErrors([edit("1", shared)], pricedAndMapped, mSource).errors.get(shared.id),
  ).toBe('c maps this model. Remove it from "Apply to" or clear its mapping first.');
});

it("names environments in a row's error only when the issue is not on all of them, as apps/web (#61857)", () => {
  const target = (label: string, aliases: Record<string, string> = {}) => ({
    label,
    unavailable: null,
    prices: {},
    aliases,
  });
  const newRow = { ...emptyPriceRow("new:1", "new-model"), inputCostPerMillionTokens: "0.09" };
  const notANumber = {
    ...emptyPriceRow("new:2", "other-model"),
    inputCostPerMillionTokens: " .",
  };
  const fresh = usagePriceRowErrors([newRow, notANumber], [target("a"), target("b")], mSource);
  expect(fresh.errors).toEqual(
    new Map([
      ["new:1", "Output is required."],
      ["new:2", "Use non-negative numbers for prices."],
    ]),
  );
  expect(fresh.incomplete).toEqual(new Set(["new:1"]));

  const targets = [target("a"), target("b", { example: "other-model" }), target("c")];
  const [row] = mergedPriceRows(targets);
  if (row === undefined) throw new Error("missing row");
  const edited = { ...row, cacheReadCostPerMillionTokens: "1" };
  expect(usagePriceRowErrors([edited], targets, mSource, "en").errors.get(row.id)).toBe(
    'Input is required on a and c. b maps this model. Remove it from "Apply to" or clear its mapping first.',
  );
});
