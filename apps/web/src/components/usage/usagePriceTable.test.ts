import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import {
  usagePriceTableChanges,
  usagePriceTableErrors,
  type UsagePriceDraft,
} from "./usagePriceTable";
import type { UsagePriceTarget } from "./usagePriceTargets";

const price = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };
const target = (
  name: string,
  prices: UsagePriceTarget["prices"],
  aliases: UsagePriceTarget["aliases"] = {},
): UsagePriceTarget => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  prices,
  aliases,
  unavailable: null,
});
const draft = (values: UsagePriceDraft["values"]): UsagePriceDraft => ({
  id: "model:example",
  model: "example",
  isNew: false,
  values,
});

describe("price table edits", () => {
  it("changes only edited columns while preserving each environment's other prices and models", () => {
    const edits = [draft({ inputCostPerMillionTokens: "3" })];
    const a = usagePriceTableChanges(
      target("a", { example: { ...price, cacheReadCostPerMillionTokens: 0 }, untouched: price }),
      edits,
    );
    const b = usagePriceTableChanges(
      target("b", { example: { ...price, outputCostPerMillionTokens: 10 } }),
      edits,
    );
    expect(a.changes).toEqual([
      {
        model: "example",
        price: { ...price, inputCostPerMillionTokens: 3, cacheReadCostPerMillionTokens: 0 },
      },
    ]);
    expect(b.changes).toEqual([
      { model: "example", price: { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 10 } },
    ]);
  });

  it("batches new rows and resets, and distinguishes blank cache rates from explicit zero", () => {
    const plan = usagePriceTableChanges(target("a", { example: price }), [
      { ...draft({}), removed: true },
      {
        id: "new:1",
        model: "  vendor/Model  ",
        isNew: true,
        values: {
          inputCostPerMillionTokens: "2",
          outputCostPerMillionTokens: "8",
          cacheReadCostPerMillionTokens: "0",
          cacheWriteCostPerMillionTokens: "",
        },
      },
    ]);
    expect(plan.errors.size).toBe(0);
    expect(plan.changes).toEqual([
      { model: "example", price: null },
      { model: "vendor/Model", price: { ...price, cacheReadCostPerMillionTokens: 0 } },
    ]);
  });

  it("leaves automatic pricing and mapped models alone when an edit on a shared row is cleared", () => {
    const edits = [draft({ cacheReadCostPerMillionTokens: "" })];
    const custom = usagePriceTableChanges(
      target("a", { example: { ...price, cacheReadCostPerMillionTokens: 1 } }),
      edits,
    );
    const automatic = usagePriceTableChanges(target("b", {}), edits);
    const mapped = usagePriceTableChanges(target("c", {}, { example: "other-model" }), edits);
    expect(custom).toEqual({ changes: [{ model: "example", price }], errors: new Map() });
    expect(automatic).toEqual({ changes: [], errors: new Map() });
    expect(mapped).toEqual({ changes: [], errors: new Map() });
  });

  it("keeps rejecting non-empty price edits on mapped models", () => {
    const mapped = usagePriceTableChanges(target("b", {}, { example: "other-model" }), [
      draft({ cacheReadCostPerMillionTokens: "1" }),
    ]);
    expect(mapped.changes).toEqual([]);
    expect(mapped.errors.get("model:example")).toEqual({ kind: "mapped" });
  });

  it("names environments in a row's error only when the issue is not on all of them", () => {
    const newRow: UsagePriceDraft = {
      id: "new:1",
      model: "new-model",
      isNew: true,
      values: { inputCostPerMillionTokens: "0.09" },
    };
    const notANumber: UsagePriceDraft = {
      ...newRow,
      id: "new:2",
      model: "other-model",
      values: { inputCostPerMillionTokens: " ." },
    };
    expect(
      usagePriceTableErrors([target("a", {}), target("b", {})], [newRow, notANumber], "en"),
    ).toEqual(
      new Map([
        ["new:1", { message: "Output is required.", incomplete: true }],
        ["new:2", { message: "Use non-negative numbers for prices.", incomplete: false }],
      ]),
    );
    const errors = usagePriceTableErrors(
      [target("a", {}), target("b", {}, { example: "other-model" }), target("c", {})],
      [draft({ cacheReadCostPerMillionTokens: "1" })],
      "en",
    );
    expect(errors.get("model:example")).toEqual({
      message:
        'Input is required on a and c. b maps this model. Remove it from "Apply to" or clear its mapping first.',
      incomplete: false,
    });
  });

  it("leaves automatic pricing alone when an edit on a shared row is cleared", () => {
    const edits = [draft({ cacheReadCostPerMillionTokens: "" })];
    const custom = usagePriceTableChanges(
      target("a", { example: { ...price, cacheReadCostPerMillionTokens: 1 } }),
      edits,
    );
    const automatic = usagePriceTableChanges(target("b", {}), edits);
    expect(custom).toEqual({ changes: [{ model: "example", price }], errors: new Map() });
    expect(automatic).toEqual({ changes: [], errors: new Map() });
  });
});
