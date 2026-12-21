import { expect, it } from "vite-plus/test";
import { markdownWithoutHtmlComments } from "./markdownHtml.ts";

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
