import { expect, it } from "@effect/vitest";

import {
  DOCUMENT_ATTRIBUTES,
  DOCUMENT_IMAGE_SOURCE,
  documentStyle,
  notebookOutputHeight,
} from "./officePreviewFrames.ts";

it("keeps OpenDocument's normal weight and style on any element, headings included", () => {
  expect(DOCUMENT_ATTRIBUTES).toEqual(
    expect.arrayContaining(["data-odf-normal-weight", "data-odf-normal-style"]),
  );
  for (const output of [false, true]) {
    const style = documentStyle(["bg", "fg", "card", "border"], "light", 1, output);
    expect(style).toContain("}[data-odf-normal-weight]{font-weight:400}");
    expect(style).toContain("}[data-odf-normal-style]{font-style:normal}");
  }
});

it("keeps a reversed list's numbering in document pages and notebook HTML outputs", () => {
  expect(DOCUMENT_ATTRIBUTES).toContain("reversed");
});

it("keeps data URL images declared as image/jpg in document pages and notebook HTML outputs", () => {
  expect(DOCUMENT_IMAGE_SOURCE.test("data:image/jpg;base64,/9j/4AAQ")).toBe(true);
  expect(DOCUMENT_IMAGE_SOURCE.test("data:image/jpeg;base64,/9j/4AAQ")).toBe(true);
  expect(DOCUMENT_IMAGE_SOURCE.test("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
});

it("hides markers on OpenDocument list levels with no number format", () => {
  expect(DOCUMENT_ATTRIBUTES).toContain("data-odf-unmarked");
  expect(documentStyle(["bg", "fg", "card", "border"], "light", 1, false)).toContain(
    "ul[data-odf-unmarked]>li{list-style:none}",
  );
});

it("keeps an OpenDocument list number's prefix and suffix, as 1) and (i), as apps/web (#56777)", () => {
  expect(DOCUMENT_ATTRIBUTES).toEqual(
    expect.arrayContaining(["data-odf-prefix", "data-odf-suffix", "data-odf-format"]),
  );
  const style = documentStyle(["bg", "fg", "card", "border"], "light", 1, false);
  expect(style).toContain(
    'li[data-odf-suffix]::marker{content:attr(data-odf-prefix) counter(list-item,var(--odf-counter,decimal)) attr(data-odf-suffix) " "}',
  );
  expect(style).toContain("li[data-odf-format=i]{--odf-counter:lower-roman}");
});

it("grows a wide notebook output by the horizontal scrollbar its frame paints", () => {
  expect(notebookOutputHeight(120.2, 400, 400)).toBe(121);
  expect(notebookOutputHeight(120.2, 400, 390)).toBe(131);
});
