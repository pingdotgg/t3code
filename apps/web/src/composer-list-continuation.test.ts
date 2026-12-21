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

  it.each([
    ["* [x] done", "* [x] done\n* [ ] "],
    ["1. [x] done", "1. [x] done\n2. [ ] "],
  ])("continues %j as an unchecked task with the same marker", (value, expected) => {
    expect(applyEdit(value, listContinuationForEnter(value, value.length)!)).toBe(expected);
  });

  it("renumbers following items after a numbered task", () => {
    const value = "1. [x] a\n2. [ ] b";
    expect(applyEdit(value, listContinuationForEnter(value, "1. [x] a".length)!)).toBe(
      "1. [x] a\n2. [ ] \n3. [ ] b",
    );
  });

  it.each([
    ["-  [x] done", "-  [x] done\n- [ ] "],
    ["-  [ ] ", ""],
    // Padding past four columns makes the checkbox indented code, not a task.
    ["*\t\t[ ] ", "*\t\t[ ] \n* "],
  ])("reads a checkbox after padded bullet %j", (line, expected) => {
    expect(applyEdit(line, listContinuationForEnter(line, line.length)!)).toBe(expected);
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

  it("lifts an empty nested item one level per press before leaving the list", () => {
    let value = "1. parent\n   1. child\n      1. ";
    for (const expected of [
      "1. parent\n   1. child\n   2. ",
      "1. parent\n   1. child\n2. ",
      "1. parent\n   1. child\n",
    ]) {
      value = applyEdit(value, listContinuationForEnter(value, value.length)!);
      expect(value).toBe(expected);
    }
  });

  it("renumbers the parent list after lifting an empty nested item", () => {
    const value = "1. a\n   1. \n2. b";
    const edit = listContinuationForEnter(value, value.indexOf("\n2."))!;
    expect(applyEdit(value, edit)).toBe("1. a\n2. \n3. b");
    expect(edit.cursorAfter).toBe("1. a\n2. ".length);
  });

  it("refuses to split a supplementary currency skill chip", () => {
    const value = "1. 𑿝review go";
    const cursor = value.indexOf(" go") - 1;
    expect(listContinuationForEnter(value, cursor)).toBeNull();
  });

  it("refuses to split an inline chip", () => {
    const value = "1. @README.md go";
    const cursor = value.indexOf("README") + 2;
    expect(listContinuationForEnter(value, cursor)).toBeNull();
  });

  it.each([
    [
      "1. Plan\n   1. First\n   2. \n   3. Third\n2. Next",
      "1. Plan\n   1. First\n2. \n   1. Third\n3. Next",
    ],
    ["1. Plan\n   1) First\n   2) \n   3) Third", "1. Plan\n   1) First\n2. \n   1) Third"],
    [
      "9. Plan\n   1. First\n   2. \n   3. Third\n      - Deep",
      "9. Plan\n   1. First\n10. \n    1. Third\n       - Deep",
    ],
  ])(
    "restarts the items an empty nested item adopts when Enter lifts it in %j",
    (value, expected) => {
      const cursor = value.indexOf(" \n   3") + 1;
      expect(applyEdit(value, listContinuationForEnter(value, cursor)!)).toBe(expected);
    },
  );
});

describe("composer list indentation", () => {
  // regression: #17124 Tab must nest a numbered item at its parent's content column
  it.each([
    ["1. parent\n2. child", "1. parent\n   1. child"],
    ["10. parent\n11. child", "10. parent\n    1. child"],
    ["1.\tparent\n2. child", "1.\tparent\n    1. child"],
    ['1. @"file\n   9. name"\n2. child', '1. @"file\n   9. name"\n   1. child'],
  ])("nests %j as a first child and keeps the caret on its text", (value, expected) => {
    const cursor = value.lastIndexOf("child") + 2;
    const edit = listIndentForTab(value, cursor, cursor)!;
    expect(applyEdit(value, edit)).toBe(expected);
    expect(edit.cursorAfter).toBe(expected.lastIndexOf("child") + 2);
  });

  it("continues the numbering of an existing nested sibling", () => {
    const value = "1. parent\n   1. first\n2. second";
    const edit = listIndentForTab(value, value.length, value.length)!;
    expect(applyEdit(value, edit)).toBe("1. parent\n   1. first\n   2. second");
  });

  it.each([
    ["1. a\n2. b\n3. c\n4. d", "1. a\n   1. b\n2. c\n3. d"],
    ["1. a\n2. b\n3) c", "1. a\n   1. b\n3) c"],
    ["1. a\n2. b\n   - x\n3. c", "1. a\n   1. b\n   - x\n2. c"],
  ])("renumbers following siblings when indenting %j to %j", (value, expected) => {
    const cursor = value.indexOf("b");
    const edit = listIndentForTab(value, cursor, cursor)!;
    expect(applyEdit(value, edit)).toBe(expected);
    expect(edit.cursorAfter).toBe(expected.indexOf("b"));
  });

  it.each(["- parent\n- child", "1. parent\n2. child", "1. a\n2. child\n3. c", "  7. child"])(
    "undoes Tab on %j with Shift+Tab and keeps the caret on its text",
    (value) => {
      const cursor = value.lastIndexOf("child") + 2;
      const nest = listIndentForTab(value, cursor, cursor)!;
      const nested = applyEdit(value, nest);
      const edit = listOutdentForTab(nested, nest.cursorAfter, nest.cursorAfter)!;
      expect(applyEdit(nested, edit)).toBe(value);
      expect(edit.cursorAfter).toBe(cursor);
    },
  );

  it.each([
    ["1. a\n   1. b\n2. c", "1. a\n2. b\n3. c"],
    ["- a\n  5. b", "- a\n5. b"],
  ])("outdents %j to %j and renumbers only within the parent's list", (value, expected) => {
    const edit = listOutdentForTab(value, value.indexOf("b"), value.indexOf("b"))!;
    expect(applyEdit(value, edit)).toBe(expected);
  });

  it("leaves a top-level item alone", () => {
    expect(listOutdentForTab("- item", 6, 6)).toBeNull();
  });

  // regression: #54824 Tab over a multi-line selection must indent every selected item
  it("indents every selected bullet line by one level", () => {
    const value = "- test\n- test\n- test\n  - test\n    - test";
    const end = value.indexOf("\n", 7);
    const edit = listIndentForTab(value, 0, end);
    expect(edit).not.toBeNull();
    expect(applyEdit(value, edit!)).toBe("  - test\n  - test\n- test\n  - test\n    - test");
  });

  // Select All in the rich-text composer starts after the first item's marker.
  it.each([
    ["- a\n* [ ] b\n+\tc", 2, "  - a\n  * [ ] b\n  +\tc"],
    ["- [ ] a\n- b\n", 6, "  - [ ] a\n  - b\n"],
    ["Notes:\n- a\n- b\n\n- c\n- d", 0, "Notes:\n  - a\n  - b\n\n  - c\n  - d"],
    ["-   a\n  - x\n- b\n- c", 13, "-   a\n  - x\n  - b\n  - c"],
    ["-   a\n- b\n- c\n\n- d", 7, "-   a\n    - b\n    - c\n\n  - d"],
  ])("indents every selected top-level bullet of %j alike", (value, start, expected) => {
    const edit = listIndentForTab(value, start, value.length)!;
    expect(applyEdit(value, edit)).toBe(expected);
    expect(edit.cursorAfter).toBe(expected.length);
  });

  it.each([
    ["- a\n- b\n  - c\n- d", "- a\n  - b\n    - c\n- d"],
    ["1. a\n2. b\n3. c\n4. d", "1. a\n   1. b\n   2. c\n2. d"],
    ["1. a\n2. b\n   1. x\n   2. y\n3. c", "1. a\n   1. b\n      1. x\n      2. y\n   2. c"],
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
    ["1. a\n2. b\n   1. c\n   2. d\n3. e", "1. a\n   1. b\n      1. c\n   2. d\n2. e"],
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

  it.each([
    ["1. a\n   1. b\n   2. c\n   3. e\n2. d", "b", "1. a\n2. b\n   1. c\n   2. e\n3. d"],
    // A lifted item that starts its own list, or whose number widens, has a deeper content column.
    ["- a\n  1. b\n  2. c\n     - d", "b", "- a\n1. b\n   1. c\n      - d"],
    ["9. a\n   1. b\n   2. c\n      - d", "b", "9. a\n10. b\n    1. c\n       - d"],
    // The padding cancels the narrower number, and d's tab no longer starts with c's indent.
    ["9. a\n   9. b\n   10. c\n   \t   - d", "b", "9. a\n10. b\n    1. c\n       - d"],
    // e's tab keeps it beside d; as spaces one column deeper it would nest under d.
    [
      "9. a\n   1. b\n   2. c\n      - d\n   \t   - e",
      "b",
      "9. a\n10. b\n    1. c\n       - d\n       - e",
    ],
    // One column wider, e reaches d's content column but still lacks d's indent.
    [
      "9. a\n   1. b\n   2. c\n      - d\n   \t    - e",
      "b",
      "9. a\n10. b\n    1. c\n       - d\n       - e",
    ],
    // A selected sibling is lifted too and leaves its unselected child in place.
    ["- a\n  1. b\n  2. c\n     - d\n  3. e", "b\n  2. c", "- a\n1. b\n2. c\n     - d\n   1. e"],
  ])("restarts and aligns the items Shift+Tab on %j leaves under %j", (value, lifted, expected) => {
    const start = value.indexOf(lifted);
    const edit = listOutdentForTab(value, start, start + lifted.length - 1)!;
    expect(applyEdit(value, edit)).toBe(expected);
  });

  it("keeps a selected grandchild under its parent when lifting renumbers that parent", () => {
    const value = "1. a\n   1. b\n   10. c\n       - d\n2. e";
    const edit = listOutdentForTab(value, value.indexOf("b"), value.indexOf("d") + 1)!;
    expect(applyEdit(value, edit)).toBe("1. a\n2. b\n3. c\n   - d\n4. e");
  });

  it("keeps the caret off a renumbered marker when the selection ends at a line start", () => {
    const value = "8. a\n   1. b\n9. c";
    const edit = listOutdentForTab(value, value.indexOf("b"), value.indexOf("9"))!;
    const result = applyEdit(value, edit);
    expect(result).toBe("8. a\n9. b\n10. c");
    expect(edit.cursorAfter).toBe(result.indexOf("10."));
  });

  it.each([
    ["1. a\n2. b\n   1. x\n   2. y\n3. c", "1. a\n   1. b\n   2. x\n   3. y\n2. c"],
    [
      "1. a\n   1. a1\n2. b\n   1. x\n   2. y\n3. c",
      "1. a\n   1. a1\n   2. b\n   3. x\n   4. y\n2. c",
    ],
    // A wider number pushes the item's own children to its new content column.
    [
      "1. a\n   8. a1\n2. b\n   1. x\n      - deep\n   2. y\n3. c",
      "1. a\n   8. a1\n   9. b\n   10. x\n       - deep\n   11. y\n2. c",
    ],
    ["1. a\n2. b\n   1) x\n   2) y\n3. c", "1. a\n   1. b\n   1) x\n   2) y\n2. c"],
    ["1. a\n2. b\n   1. x\n   2. y\n\n3. c", "1. a\n   1. b\n   2. x\n   3. y\n\n3. c"],
    // Sub-items indented differently from the new siblings stay a separate list.
    [
      "1. a\n\t1. a1\n2. b\n    1. x\n    2. y\n3. c",
      "1. a\n\t1. a1\n\t2. b\n    1. x\n    2. y\n2. c",
    ],
  ])("renumbers former ordered sub-items when Tab indents %j", (value, expected) => {
    const cursor = value.indexOf("b") + 1;
    const edit = listIndentForTab(value, cursor, cursor)!;
    const result = applyEdit(value, edit);
    expect(result).toBe(expected);
    expect(edit.cursorAfter).toBe(result.indexOf("b") + 1);
  });

  it.each([
    [
      "1. a\n   1. a1\n2. b\n   1. x\n   2. y\n3. c",
      "1. a\n   1. a1\n   2. b\n      1. x\n   3. y\n2. c",
    ],
    // The selected child's own indent does not end the list it leaves behind.
    [
      "1. a\n   1. a1\n2. b\n\t1. x\n   2. y\n3. c",
      "1. a\n   1. a1\n   2. b\n       1. x\n   3. y\n2. c",
    ],
    [
      "1. a\n     1. a1\n2. b\n\t1. x\n     2. y\n3. c",
      "1. a\n     1. a1\n     2. b\n         1. x\n     3. y\n2. c",
    ],
  ])(
    "renumbers unselected former sub-items while Tab moves selected ones in %j",
    (value, expected) => {
      const edit = listIndentForTab(value, value.indexOf("b"), value.indexOf("x") + 1)!;
      const result = applyEdit(value, edit);
      expect(result).toBe(expected);
      expect(edit.cursorAfter).toBe(result.indexOf("x") + 1);
    },
  );
});

describe("nextOrderedMarkerText", () => {
  it.each([
    ["1.", "2."],
    ["1)", "2)"],
    ["09.", "10."],
    ["001)", "002)"],
    ["99.", "100."],
    ["99999999999999999999.", "99999999999999999999."],
  ])("counts %s up to %s", (marker, expected) => {
    expect(nextOrderedMarkerText(marker)).toBe(expected);
  });
});

describe("composer list renumbering", () => {
  it("renumbers following items with their padding and leaves the caret after the inserted marker", () => {
    const value = "1. @README.md go\n2. two\n03. three\n10. four";
    const edit = listContinuationForEnter(value, value.indexOf("go"))!;
    expect(applyEdit(value, edit)).toBe("1. @README.md \n2. go\n3. two\n04. three\n5. four");
    expect(edit.cursorAfter).toBe("1. @README.md \n2. ".length);
  });

  it("renumbers indented paren siblings across tab-indented children and stops at a parent", () => {
    const value = "  1) a\n\t1) child\n  2) b\n1) parent\n  3) untouched";
    const edit = listContinuationForEnter(value, value.indexOf("\n"))!;
    expect(applyEdit(value, edit)).toBe(
      "  1) a\n  2) \n\t1) child\n  3) b\n1) parent\n  3) untouched",
    );
    expect(edit.cursorAfter).toBe("  1) a\n  2) ".length);
  });

  // regression: #14332 continuing a numbered list must renumber following items only up to the list boundary
  it.each([
    ["a blank line", ""],
    ["plain text", "text"],
    ["a different delimiter", "1) other list"],
  ])("stops renumbering at %s", (_label, boundary) => {
    const value = `1. a\n2. b\n${boundary}\n3. untouched`;
    const edit = listContinuationForEnter(value, value.indexOf("\n"))!;
    expect(applyEdit(value, edit)).toBe(`1. a\n2. \n3. b\n${boundary}\n3. untouched`);
  });

  it("preserves multiline chip contents while renumbering surrounding items", () => {
    const value = '1. a\n2. @"file\n2. name" \n3. b';
    const edit = listContinuationForEnter(value, value.indexOf("\n"))!;
    expect(applyEdit(value, edit)).toBe('1. a\n2. \n3. @"file\n2. name" \n4. b');
  });
});
