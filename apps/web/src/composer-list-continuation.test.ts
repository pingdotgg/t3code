import { describe, expect, it } from "vite-plus/test";

import {
  listContinuationForEnter,
  listIndentForTab,
  listOutdentForTab,
  nextOrderedMarkerText,
} from "./composer-list-continuation";

function applyEdit(value: string, edit: { start: number; end: number; replacement: string }) {
  return value.slice(0, edit.start) + edit.replacement + value.slice(edit.end);
}

describe("composer list continuation", () => {
  it("continues bullets and keeps indentation", () => {
    expect(applyEdit("- foo", listContinuationForEnter("- foo", 5)!)).toBe("- foo\n- ");
    expect(applyEdit("  * foo", listContinuationForEnter("  * foo", 7)!)).toBe("  * foo\n  * ");
  });

  it("continues tasks unchecked", () => {
    expect(applyEdit("- [x] done", listContinuationForEnter("- [x] done", 10)!)).toBe(
      "- [x] done\n- [ ] ",
    );
  });

  it("splits mid-line items", () => {
    expect(applyEdit("1. foobar", listContinuationForEnter("1. foobar", 5)!)).toBe(
      "1. fo\n2. obar",
    );
  });

  it("does not treat a ten-digit number as a list marker", () => {
    expect(listContinuationForEnter("1234567890. foo", 15)).toBeNull();
  });

  it("exits the list on an empty item", () => {
    expect(applyEdit("1. foo\n2. ", listContinuationForEnter("1. foo\n2. ", 10)!)).toBe("1. foo\n");
    expect(applyEdit("- ", listContinuationForEnter("- ", 2)!)).toBe("");
    expect(applyEdit("1)\t", listContinuationForEnter("1)\t", 3)!)).toBe("");
    expect(applyEdit("- [ ] ", listContinuationForEnter("- [ ] ", 6)!)).toBe("");
    expect(applyEdit("* [ ] ", listContinuationForEnter("* [ ] ", 6)!)).toBe("");
    expect(applyEdit("1. [x] a\n2. [ ] ", listContinuationForEnter("1. [x] a\n2. [ ] ", 16)!)).toBe(
      "1. [x] a\n",
    );
  });

  it.each([
    ["a. first", "a. first\nb. "],
    ["a) first", "a) first\nb) "],
    ["A. first", "A. first\nB. "],
    ["A) first", "A) first\nB) "],
    ["z. last", "z. last\nz. "],
    ["i. first", "i. first\nii. "],
    ["iv. fourth", "iv. fourth\nv. "],
    ["h. eighth\ni. ninth", "h. eighth\ni. ninth\nj. "],
    ["iv. fourth\nv. fifth", "iv. fourth\nv. fifth\nvi. "],
    ["a. [x] done", "a. [x] done\nb. [ ] "],
  ])("continues lettered and roman marker %j as %j", (value, expected) => {
    expect(applyEdit(value, listContinuationForEnter(value, value.length)!)).toBe(expected);
  });

  it.each(["Mr. Smith", "Dr. House", "No. thanks", "Si. claro", "a.no space"])(
    "ignores non-list abbreviation or missing space %j",
    (value) => {
      expect(listContinuationForEnter(value, value.length)).toBeNull();
      expect(listIndentForTab(value, value.length, value.length)).toBeNull();
    },
  );

  it("lifts an empty nested item one level per press before leaving the list", () => {
    let value = "1. parent\n   a. child\n      i. ";
    for (const expected of [
      "1. parent\n   a. child\n   b. ",
      "1. parent\n   a. child\n2. ",
      "1. parent\n   a. child\n",
    ]) {
      value = applyEdit(value, listContinuationForEnter(value, value.length)!);
      expect(value).toBe(expected);
    }
  });
});

describe("composer list indentation", () => {
  // regression: #17124 Tab must nest a numbered item at its parent's content column
  it.each([
    ["1. parent\n2. child", "1. parent\n   a. child"],
    ["1) parent\n2) child", "1) parent\n   a) child"],
    ["10. parent\n11. child", "10. parent\n    a. child"],
    ["a. parent\nb. child", "a. parent\n   i. child"],
    ["A. parent\nB. child", "A. parent\n   1. child"],
    ["I. parent\nII. child", "I. parent\n   A. child"],
    ["1. one\n   a. parent\n   b. child", "1. one\n   a. parent\n      i. child"],
    [
      "1. one\n   a. two\n      i. parent\n      ii. child",
      "1. one\n   a. two\n      i. parent\n         1. child",
    ],
    ["- parent\n2. child", "- parent\n  1. child"],
    ["- parent\nb. child", "- parent\n  a. child"],
  ])("nests %j as a first child and keeps the caret on its text", (value, expected) => {
    const cursor = value.lastIndexOf("child") + 2;
    const edit = listIndentForTab(value, cursor, cursor)!;
    expect(applyEdit(value, edit)).toBe(expected);
    expect(edit.cursorAfter).toBe(expected.lastIndexOf("child") + 2);
  });

  it.each([
    ["1. parent\n   a. first\n2. second", "1. parent\n   a. first\n   b. second"],
    [
      "1. parent\n   h. eight\n   i. nine\n2. second",
      "1. parent\n   h. eight\n   i. nine\n   j. second",
    ],
    [
      "a. parent\n   iv. four\n   v. five\nb. second",
      "a. parent\n   iv. four\n   v. five\n   vi. second",
    ],
  ])("continues the numbering of an existing nested sibling in %j", (value, expected) => {
    const edit = listIndentForTab(value, value.length, value.length)!;
    expect(applyEdit(value, edit)).toBe(expected);
  });

  it("renumbers following lettered siblings when indenting", () => {
    const value = "a. one\nb. item\nc. three";
    const expected = "a. one\n   i. item\nb. three";
    const cursor = value.indexOf("item");
    const edit = listIndentForTab(value, cursor, cursor)!;
    expect(applyEdit(value, edit)).toBe(expected);
    expect(edit.cursorAfter).toBe(expected.indexOf("item"));
  });

  it.each([
    "- parent\n- child",
    "1. parent\n2. child",
    "a. parent\nb. child",
    "1. one\n   a. parent\n   b. child\n   c. next",
  ])("undoes Tab on %j with Shift+Tab and keeps the caret on its text", (value) => {
    const cursor = value.lastIndexOf("child") + 2;
    const nest = listIndentForTab(value, cursor, cursor)!;
    const nested = applyEdit(value, nest);
    const edit = listOutdentForTab(nested, nest.cursorAfter, nest.cursorAfter)!;
    expect(applyEdit(nested, edit)).toBe(value);
    expect(edit.cursorAfter).toBe(cursor);
  });

  it.each([
    ["1. a\n   a. b\n2. c", "1. a\n2. b\n3. c", "b"],
    ["1. a\n   a. sub\n      i. item\n   b. c", "1. a\n   a. sub\n   b. item\n   c. c", "item"],
  ])("outdents %j to %j and renumbers only within the parent's list", (value, expected, text) => {
    const cursor = value.indexOf(text);
    const edit = listOutdentForTab(value, cursor, cursor)!;
    expect(applyEdit(value, edit)).toBe(expected);
  });

  // regression: #54824 Tab over a multi-line selection must indent every selected item
  it("indents every selected bullet line by one level", () => {
    const value = "- test\n- test\n- test\n  - test\n    - test";
    const end = value.indexOf("\n", 7);
    const edit = listIndentForTab(value, 0, end);
    expect(edit).not.toBeNull();
    expect(applyEdit(value, edit!)).toBe("  - test\n  - test\n- test\n  - test\n    - test");
  });

  it.each([
    ["- a\n- b\n  - c\n- d", "- a\n  - b\n    - c\n- d"],
    ["1. a\n2. b\n3. c\n4. d", "1. a\n   a. b\n   b. c\n2. d"],
    ["1. a\n2. b\n   1. x\n   2. y\n3. c", "1. a\n   a. b\n      1. x\n      2. y\n   b. c"],
  ])("nests the selected lines of %j and undoes it with Shift+Tab", (value, expected) => {
    const start = value.indexOf("b");
    const end = value.indexOf("c") + 1;
    const nest = listIndentForTab(value, start, end)!;
    const nested = applyEdit(value, nest);
    expect(nested).toBe(expected);
    expect(nest.cursorAfter).toBe(expected.indexOf("c") + 1);
    const outdent = listOutdentForTab(nested, nested.indexOf("b"), nest.cursorAfter)!;
    expect(applyEdit(nested, outdent)).toBe(value);
  });

  it.each([
    ["10. a\n- b\n  - c", "10. a\n    - b\n      - c"],
    ["- a\n  - b\n- c", "- a\n    - b\n  - c"],
    // Tab padding after a moved child's marker widens its content column past its indent.
    ["- a\n- b\n  -\td\n    - c", "- a\n  - b\n    -\td\n        - c"],
  ])("keeps the nesting of the selected lines of %j", (value, expected) => {
    const edit = listIndentForTab(value, value.indexOf("b"), value.indexOf("c") + 1)!;
    expect(applyEdit(value, edit)).toBe(expected);
  });

  // regression: children follow their parent's content column when renumbering widens it
  it("keeps the selected children nested when Shift+Tab renumbers their parent to 10", () => {
    const value = "9. a\n   1. b\n      - c";
    const edit = listOutdentForTab(value, value.indexOf("b"), value.length)!;
    expect(applyEdit(value, edit)).toBe("9. a\n10. b\n    - c");
  });

  it("keeps an unselected sibling's children nested when Shift+Tab renumbers it to 10", () => {
    const value = "8. Plan\n   1. Review\n9. Build\n   - Test";
    const start = value.indexOf("Review");
    const edit = listOutdentForTab(value, start, start + "Review".length)!;
    expect(applyEdit(value, edit)).toBe("8. Plan\n9. Review\n10. Build\n    - Test");
  });

  it("keeps the caret off a renumbered marker when the selection ends at a line start", () => {
    const value = "8. a\n   1. b\n9. c";
    const edit = listOutdentForTab(value, value.indexOf("b"), value.indexOf("9"))!;
    const result = applyEdit(value, edit);
    expect(result).toBe("8. a\n9. b\n10. c");
    expect(edit.cursorAfter).toBe(result.indexOf("10."));
  });
});

describe("nextOrderedMarkerText", () => {
  it.each([
    ["1.", "2."],
    ["1)", "2)"],
    ["a.", "b."],
    ["a)", "b)"],
    ["z.", "z."],
    ["A.", "B."],
    ["Z)", "Z)"],
    ["i.", "ii."],
    ["iv.", "v."],
    ["ix)", "x)"],
    ["xxxix.", "xxxix."],
    ["I.", "II."],
  ])("counts %s up to %s", (marker, expected) => {
    expect(nextOrderedMarkerText(marker)).toBe(expected);
  });
});

describe("composer list renumbering", () => {
  // regression: #14332 continuing a numbered list must renumber following items only up to the list boundary
  it.each([
    ["a blank line", ""],
    ["a different delimiter", "1) other list"],
    ["a different numbering style", "a. other list"],
  ])("stops renumbering at %s", (_label, boundary) => {
    const value = `1. a\n2. b\n${boundary}\n3. untouched`;
    const edit = listContinuationForEnter(value, value.indexOf("\n"))!;
    expect(applyEdit(value, edit)).toBe(`1. a\n2. \n3. b\n${boundary}\n3. untouched`);
  });

  it("renumbers following lettered items including across i.", () => {
    const value = "g. seven\nh. eight\ni. nine";
    const edit = listContinuationForEnter(value, value.indexOf("\n"))!;
    expect(applyEdit(value, edit)).toBe("g. seven\nh. \ni. eight\nj. nine");
  });
});
