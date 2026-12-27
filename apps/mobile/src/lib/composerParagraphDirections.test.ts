import { expect, it } from "vite-plus/test";
import { composerParagraphDirections } from "@t3tools/client-runtime/composer-editor/paragraph-directions";

it("uses UTF-16 paragraph ranges and carries direction to a trailing empty paragraph", () => {
  const first = "Review בדקתי את התיקון 🚀.\r\n";
  const text = first + "English stays left.\r\n";
  expect(composerParagraphDirections(text, [])).toEqual([
    { start: 0, end: first.length, direction: "rtl" },
    { start: first.length, end: text.length, direction: "ltr" },
    { start: text.length, end: text.length, direction: "ltr" },
  ]);
});

it("uses Unicode paragraph separators as boundaries for writing direction", () => {
  const first = "שלום\u2029";
  const text = first + "English.\u2029";
  expect(composerParagraphDirections(text, [])).toEqual([
    { start: 0, end: first.length, direction: "rtl" },
    { start: first.length, end: text.length, direction: "ltr" },
    { start: text.length, end: text.length, direction: "ltr" },
  ]);
});

it("marks empty code lines before the first RTL letter arrives", () => {
  expect(composerParagraphDirections("```\n\n```", [])[1]).toEqual({
    start: 4,
    end: 5,
    direction: "ltr",
    block: "body",
  });
  for (const draft of ["```\ntext", "```\n", "שלום\n```\ntext\n", "```\ntext\n\n"]) {
    expect(composerParagraphDirections(draft, []).at(-1)?.block).toBe("body");
  }
  expect(composerParagraphDirections("```\ntext\n```", []).at(-1)?.block).toBe("end");
});

it.each([
  ["indented code in a quote", ">     שלום עולם", ["ltr"]],
  ["an unclosed code fence", "שלום עולם\n```\nconst x = 1;\n", ["rtl", "ltr", "ltr", "ltr"]],
  [
    "a closed code fence",
    "שלום עולם\n```\nconst x = 1;\n```\n",
    ["rtl", "ltr", "ltr", "ltr", "rtl"],
  ],
  [
    "a Unicode separator before a fence",
    "שלום\u2029```\nבדקתי את התיקון\n```",
    ["rtl", "ltr", "ltr", "ltr"],
  ],
  [
    "a Unicode separator after a fence",
    "```\ncode\n```\u2029שלום עולם",
    ["ltr", "ltr", "ltr", "rtl"],
  ],
  [
    "a display math block",
    "שלום\u2029$$\u2029בדקתי את התיקון\u2029$$\u2029שלום עולם",
    ["rtl", "ltr", "ltr", "ltr", "rtl"],
  ],
])("uses the expected direction around %s", (_case, text, directions) => {
  expect(composerParagraphDirections(text, []).map(({ direction }) => direction)).toEqual(
    directions,
  );
});

it("ignores URL schemes regardless of case when choosing the prose direction", () => {
  const text = "Open HTTPS://example.com/בדקתי–את–כל–השינויים";
  expect(composerParagraphDirections(text, [])).toEqual([
    { start: 0, end: text.length, direction: "ltr" },
  ]);
});

it("ignores chip labels, code and URLs when choosing the prose direction", () => {
  const chip = "@בדקתי את השינוי לפני המיזוג";
  const text =
    `Review ${chip} now. \`בדקתי את כל השינויים\` https://example.com/בדקתי\n` +
    "Review בבקשה בדוק את התיקון.\n" +
    "```\nבדקתי את כל השינויים\n```\n";
  expect(
    composerParagraphDirections(text, [{ start: 7, end: 7 + chip.length }]).map(
      ({ direction }) => direction,
    ),
  ).toEqual(["ltr", "rtl", "ltr", "ltr", "ltr", "rtl"]);
});
