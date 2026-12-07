import { expect, it } from "@effect/vitest";

import { DOCUMENT_ATTRIBUTES, documentStyle } from "./officePreviewFrames.ts";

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
