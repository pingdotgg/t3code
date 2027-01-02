import { expect, it } from "@effect/vitest";

import { DOCUMENT_ATTRIBUTES, documentStyle } from "./officePreviewFrames.ts";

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

it("numbers an OpenDocument item with a suffix from its own start value, as apps/web (#69297)", () => {
  const style = documentStyle(["bg", "fg", "card", "border"], "light", 1, false);
  expect(style).toContain(
    "li[data-odf-suffix][value]{counter-set:list-item attr(value type(<integer>))}",
  );
});

it("shows the checkboxes of an OpenDocument task list, as apps/web (#63058)", () => {
  expect(DOCUMENT_ATTRIBUTES).toContain("data-odf-bullet");
  const style = documentStyle(["bg", "fg", "card", "border"], "light", 1, false);
  for (const box of ["☐", "☑", "☒"]) {
    expect(style).toContain(`li[data-odf-bullet="${box}"]{list-style-type:"${box} "}`);
  }
});

it("keeps a notebook's hidden HTML output hidden, as apps/web (#64670)", () => {
  expect(DOCUMENT_ATTRIBUTES).toContain("hidden");
});

it("shows OpenDocument all-caps text in capitals, as apps/web (#68345)", () => {
  expect(DOCUMENT_ATTRIBUTES).toContain("data-odf-caps");
  const style = documentStyle(["bg", "fg", "card", "border"], "light", 1, false);
  expect(style).toContain("[data-rtf-caps],[data-odf-caps]{text-transform:uppercase}");
});

it("shows RTF small caps, as apps/web (#68837)", () => {
  expect(DOCUMENT_ATTRIBUTES).toContain("data-rtf-small-caps");
  const style = documentStyle(["bg", "fg", "card", "border"], "light", 1, false);
  expect(style).toContain(
    "[data-rtf-small-caps],[data-odf-small-caps]{font-variant-caps:small-caps}",
  );
});

it("keeps RTF Symbol glyphs as written under all caps, as apps/web (#70727)", () => {
  expect(DOCUMENT_ATTRIBUTES).toContain("data-rtf-symbol");
  const style = documentStyle(["bg", "fg", "card", "border"], "light", 1, false);
  expect(style).toContain("[data-rtf-symbol]{text-transform:none;font-variant-caps:normal}");
});

it("letters an OpenDocument list aa, bb, cc after z, as apps/web (#69537)", () => {
  const style = documentStyle(["bg", "fg", "card", "border"], "light", 1, false);
  expect(style).toContain(
    "@counter-style odf-doubled-lower-alpha{system:symbolic;symbols:a b c d e f g h i j k l m n o p q r s t u v w x y z}",
  );
  expect(style).toContain(
    "ol[data-odf-format=aa]>li{--odf-counter:odf-doubled-lower-alpha;list-style-type:odf-doubled-lower-alpha}",
  );
  expect(style).toContain(
    "ol[data-odf-format=AA]>li{--odf-counter:odf-doubled-upper-alpha;list-style-type:odf-doubled-upper-alpha}",
  );
});

it("shows OpenDocument small-caps text in small capitals, as apps/web (#69848)", () => {
  expect(DOCUMENT_ATTRIBUTES).toContain("data-odf-small-caps");
  const style = documentStyle(["bg", "fg", "card", "border"], "light", 1, false);
  expect(style).toContain(
    "[data-rtf-small-caps],[data-odf-small-caps]{font-variant-caps:small-caps}",
  );
});
