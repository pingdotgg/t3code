import { assert, it } from "@effect/vitest";

import { copyRange, LAST_CELL } from "./sheetSelection.ts";

const used = { top: 0, left: 0, bottom: 9, right: 3 };

it("a copy grows over merged cells and stops at the used range", () => {
  const merges = [{ top: 2, left: 1, bottom: 4, right: 2 }];
  assert.deepStrictEqual(
    copyRange({ anchor: { row: 3, col: 0 }, focus: { row: 3, col: 1 } }, merges, used),
    { top: 2, left: 0, bottom: 4, right: 2 },
  );
  assert.deepStrictEqual(
    copyRange({ anchor: { row: LAST_CELL.row, col: 1 }, focus: { row: 0, col: 1 } }, [], used),
    { top: 0, left: 1, bottom: 9, right: 1 },
  );
  assert.strictEqual(
    copyRange({ anchor: { row: 0, col: 0 }, focus: { row: 999, col: 999 } }, [], {
      top: 0,
      left: 0,
      bottom: 999,
      right: 999,
    }),
    undefined,
  );
});
