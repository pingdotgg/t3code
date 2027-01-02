import { describe, expect, it } from "vite-plus/test";

import {
  isUsagePriceEdit,
  parseUsagePriceForm,
  parseUsagePriceRate,
  usagePriceForm,
} from "./usagePriceForm.ts";

describe("model price entry", () => {
  it("keeps free cache tokens distinct from blank cache prices", () => {
    const parsed = parseUsagePriceForm({
      ...usagePriceForm(),
      model: "example-model",
      inputCostPerMillionTokens: "2",
      outputCostPerMillionTokens: "8",
      cacheReadCostPerMillionTokens: "0",
      cacheWriteCostPerMillionTokens: " ",
    });
    expect(parsed?.price).toEqual({
      inputCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 8,
      cacheReadCostPerMillionTokens: 0,
    });
  });

  it.each(["", "$2"])("rejects invalid required prices: %j", (inputCostPerMillionTokens) => {
    expect(
      parseUsagePriceForm({
        ...usagePriceForm("example-model", {
          inputCostPerMillionTokens: 2,
          outputCostPerMillionTokens: 8,
        }),
        inputCostPerMillionTokens,
      }),
    ).toBeNull();
  });

  it("rejects positive prices too small to represent instead of saving them as free", () => {
    const form = usagePriceForm("example-model", {
      inputCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 1,
    });
    expect(parseUsagePriceForm({ ...form, cacheReadCostPerMillionTokens: "1e-324" })).toBeNull();
    expect(parseUsagePriceForm({ ...form, inputCostPerMillionTokens: "0,1e-400" })).toBeNull();
    for (const [raw, value] of [
      ["0e-324", 0],
      ["0.000e-999", 0],
      ["5e-324", 5e-324],
    ] as const) {
      expect(
        parseUsagePriceForm({ ...form, cacheReadCostPerMillionTokens: raw })?.price
          .cacheReadCostPerMillionTokens,
      ).toBe(value);
    }
  });

  it("accepts and parses Persian and Arabic-Indic digits with Arabic decimal separators", () => {
    for (const [raw, value] of [
      ["۳٫۵", 3.5],
      ["٣٫٥", 3.5],
      ["3٫5", 3.5],
      ["۳,۵", 3.5],
      ["۳٫۵e-۱", 0.35],
      ["٫۵", 0.5],
      ["۳٫", 3],
      ["۰", 0],
      ["٠", 0],
    ] as const) {
      expect(isUsagePriceEdit("", raw)).toBe(true);
      expect(parseUsagePriceRate(raw)).toBe(value);
    }
    expect(isUsagePriceEdit("", "۳٫۵٫")).toBe(false);
    expect(parseUsagePriceRate("۳٫۵٫")).toBeNull();
    expect(isUsagePriceEdit("", "3,5٫2")).toBe(false);
    expect(parseUsagePriceRate("3,5٫2")).toBeNull();
    expect(parseUsagePriceRate("۰٫۱e-۴۰۰")).toBeNull();
    expect(
      parseUsagePriceForm({
        ...usagePriceForm(),
        model: "example-model",
        inputCostPerMillionTokens: "۳٫۵",
        outputCostPerMillionTokens: "٣٫٥",
        cacheReadCostPerMillionTokens: "۰",
      })?.price,
    ).toEqual({
      inputCostPerMillionTokens: 3.5,
      outputCostPerMillionTokens: 3.5,
      cacheReadCostPerMillionTokens: 0,
    });
  });
});
