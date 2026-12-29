import { describe, expect, it } from "vite-plus/test";

import { selectionAt } from "@betteroffice/xlsx/headless";

import { extendSelection, hiddenSpan, lastCell, parseSpans, selectCell } from "./sheet-cells";

describe("selectCell", () => {
  it("resolves the merged cell reached after stepping off hidden rows or columns", () => {
    const c5e5 = { top: 4, bottom: 4, left: 2, right: 4 };
    const rows3to4 = { rows: [{ start: 2, end: 3 }], columns: [] };
    expect(selectCell({ row: 2, col: 3 }, [c5e5], rows3to4)).toEqual(
      selectionAt({ row: 4, col: 2 }),
    );
    expect(
      selectCell({ row: 2, col: 3 }, [{ top: 2, bottom: 3, left: 3, right: 4 }, c5e5], rows3to4),
    ).toEqual(selectionAt({ row: 4, col: 2 }));
    expect(
      selectCell(
        { row: lastCell.row, col: 3 },
        [{ top: lastCell.row - 3, bottom: lastCell.row - 2, left: 2, right: 4 }],
        { rows: [{ start: lastCell.row - 1, end: lastCell.row }], columns: [] },
      ),
    ).toEqual(selectionAt({ row: lastCell.row - 3, col: 2 }));
  });
});

describe("extendSelection", () => {
  it("keeps a drag or Shift+click inside one merged cell as that cell", () => {
    const b1 = selectionAt({ row: 0, col: 1 });
    const b1d1 = [{ top: 0, left: 1, bottom: 0, right: 3 }];
    expect(extendSelection(b1, { row: 0, col: 2 }, b1d1)).toEqual(b1);
    expect(extendSelection(b1, { row: 0, col: 4 }, b1d1)).toEqual({
      anchor: { row: 0, col: 1 },
      focus: { row: 0, col: 4 },
    });
  });
});

describe("hiddenSpan and parseSpans", () => {
  it("normalizes spans and matches linear lookups for sorted, unsorted, and overlapping inputs", () => {
    expect(parseSpans(["10:12", "2:4", "5:6", "4:8", "bad", "0:2", "5:3", "20"], "rows")).toEqual([
      { start: 1, end: 7 },
      { start: 9, end: 11 },
      { start: 19, end: 19 },
    ]);
    expect(parseSpans(["E:G", "B:C", "D:E", "A"], "columns")).toEqual([{ start: 0, end: 6 }]);

    const sorted = Array.from({ length: 16 }, (_, i) => ({ start: i * 4, end: i * 4 + 1 }));
    expect(hiddenSpan(0, sorted)).toBe(sorted[0]);
    expect(hiddenSpan(29, sorted)).toBe(sorted[7]);
    expect(hiddenSpan(30, sorted)).toBeUndefined();
    expect(hiddenSpan(61, sorted)).toBe(sorted[15]);
    expect(hiddenSpan(Number.NaN, sorted)).toBeUndefined();

    const overlapping = [
      { start: 0, end: 10 },
      ...Array.from({ length: 10 }, (_, i) => ({ start: i * 2, end: i * 2 + 2 })),
    ];
    expect(hiddenSpan(4, overlapping)).toBe(overlapping[0]);
    expect(hiddenSpan(19, overlapping)).toBe(overlapping[10]);
  });
});
