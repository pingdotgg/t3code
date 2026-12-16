import { expect, it } from "vite-plus/test";

import { EMPTY_REUSE_TALLY, parseDefinitions, reusePercent, tallyEdit } from "./reuse.ts";

it("counts calls to existing definitions as reuse and new ones as created, like ponytail", () => {
  const known = parseDefinitions(
    [
      "src/format.ts:3:export function formatPrice(value: number) {",
      "src/format.ts:9:export const parseDate = (text: string) => {",
      "src/format.test.ts:1:export function onlyInTests() {",
      "lib/util.py:4:def slugify(text):",
    ].join("\n"),
  );
  expect([...known].toSorted()).toEqual(["formatPrice", "parseDate", "slugify"]);

  let tally = tallyEdit(
    EMPTY_REUSE_TALLY,
    {
      file: "src\\cart.ts",
      before: "const total = 0;",
      after: [
        "const total = 0;",
        "export function cartLabel(cart: Cart) {",
        "  return formatPrice(cart.total) + parseDate(cart.at) + run(cart);",
        "}",
      ].join("\n"),
    },
    known,
  );
  expect([...tally.reused].toSorted()).toEqual(["formatPrice", "parseDate"]);
  expect([...tally.created]).toEqual(["cartLabel"]);
  expect(reusePercent(tally)).toBe(67);

  // Tests and non-source files never count.
  tally = tallyEdit(
    tally,
    { file: "src/cart.test.ts", before: "", after: "export function helper() { formatPrice(1) }" },
    known,
  );
  expect(reusePercent(tally)).toBe(67);
  expect(reusePercent(EMPTY_REUSE_TALLY)).toBeUndefined();
});
