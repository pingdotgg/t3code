import { expect, it } from "vite-plus/test";
import { markdownPlainText, markdownWithoutHtmlComments } from "./markdownHtml.ts";

it("drops bot metadata comments and keeps comments that code shows", () => {
  const body = [
    "<!-- coderabbit-ai-generated:v1 -->",
    "",
    "#### Approvability",
    "",
    "> <details><!-- quoted --><summary>Run</summary></details>",
    "",
    "Use `<!-- inline -->` here.",
    "",
    "```html",
    "<!-- fenced -->",
    "```",
    "<!-- final_review_risk_label",
    "**Merge Risk:** low",
    "-->",
  ].join("\n");
  expect(markdownWithoutHtmlComments(body)).toBe(
    [
      "#### Approvability",
      "",
      "> <details><summary>Run</summary></details>",
      "",
      "Use `<!-- inline -->` here.",
      "",
      "```html",
      "<!-- fenced -->",
      "```",
      "",
    ].join("\n"),
  );
  expect(
    markdownWithoutHtmlComments(
      '<!-- Macroscope (Approvability) -->\n<!-- macroscope-meta: {"kind":"approvability"} -->',
    ).trim(),
  ).toBe("");
});

it("reads a bot comment as plain text for a native preview", () => {
  expect(
    markdownPlainText(
      '<!-- coderabbit-ai-generated: metadata -->\n<a href="https://example.org">Review</a>\n\n**Risk:** `low`',
    ),
  ).toBe("Review\nRisk: low");
});

it.each([
  ["- [x] Merge now", "[x] Merge now"],
  ["- [ ] Merge now", "[ ] Merge now"],
  ["Allow 10<sup>6</sup> requests", "Allow 10⁶ requests"],
  ["Timeout is 10<sup>-3</sup> s; store H<sub>2</sub>O.", "Timeout is 10⁻³ s; store H₂O."],
  ["See Q<sup>th</sup>.", "See Qth."],
])("keeps what a reviewer must read in %j", (body, expected) => {
  expect(markdownPlainText(body)).toBe(expected);
});
