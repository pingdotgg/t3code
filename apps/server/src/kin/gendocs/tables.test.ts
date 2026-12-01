import { assert, it } from "@effect/vitest";

import { sheetCells } from "./tables.ts";

// Invented values only.
const sheet = (field: string) => ({
  name: "Invented ledger",
  input: "ledger",
  file: "ledger.csv",
  totalsBy: field,
  columns: [
    { header: "Direction", field },
    { header: "Amount", field: "amount" },
  ],
});
const inr = (minor: number) => ({ minor, currency: "INR" });

it("a bank sheet with no row of a known way prints no total, never a zero", () => {
  const rows = [{ field_direction: "Unlisted", amount: inr(10000) }];
  assert.deepStrictEqual(sheetCells(rows, sheet("field_direction"), true).slice(2), []);
});

it("a sheet not read from the bank groups a direction column as written", () => {
  const rows = [{ field_direction: "Domestic", amount: inr(10000) }];
  assert.deepStrictEqual(sheetCells(rows, sheet("field_direction")).slice(2), [
    [{ text: "Total Domestic" }, { number: "100.00", currency: "INR" }],
  ]);
});

it("a column named like an object's own property groups as any other", () => {
  const rows = [{ constructor: "Invented value", amount: inr(10000) }];
  assert.deepStrictEqual(sheetCells(rows, sheet("constructor")).slice(2), [
    [{ text: "Total Invented value" }, { number: "100.00", currency: "INR" }],
  ]);
});
