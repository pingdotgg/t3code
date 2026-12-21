import { describe, expect, it } from "vite-plus/test";

import {
  forgeMarkdownWithHtml,
  hasVisibleForgeMarkdown,
  stripHtmlComments,
} from "./markdownHtml.ts";

const CODERABBIT_COMMENT = [
  "<!-- coderabbit-ai-generated:v1 -->",
  "",
  "<!-- This is an auto-generated comment: summarize by coderabbit.ai -->",
  "<!-- review_stack_entry_start -->",
  "",
  '<a href="https://app.coderabbit.ai/change-stack/pingdotgg/t3code/pull/62071?scope=abc&amp;cs_source=review_comment"><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change-dark.svg"><source media="(prefers-color-scheme: light)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change.svg" alt="Explain Change →" height="32"></picture></a>',
  "",
  "<!-- review_stack_entry_end -->",
  "",
  "> [!IMPORTANT]",
  "> ## Review skipped",
  "> ",
  "> Review was skipped as selected files did not have any reviewable changes.",
  "> ",
  "> <details>",
  '> <summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/cog-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/cog.svg" width="16" height="16" align="absmiddle" alt=""></picture> Run configuration</strong></summary>',
  "> <dl>",
  "> <dd>",
  "> <br>",
  "> ",
  "> - **Source mode**: Auto",
  "> - **Repository**: [pingdotgg/t3code](<https://github.com/pingdotgg/t3code>)",
  "> - **Run ID**: `795eadb6-7337-4a03-9e77-3afe44cf27eb`",
  "> ",
  "> </dd>",
  "> </dl>",
  "> </details>",
  "> ",
  '> - [ ] <!-- {"checkboxId":"e9bb8d72"} --> Trigger review',
  "",
  '<strong>Merge Risk:</strong> <strong><picture><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/risk-unassessed-16.svg" width="16" height="16" align="absmiddle" alt=""></picture> Minimal</strong> · previous review <code>c145c</code>',
  "",
  "<!-- final_review_risk_label",
  "**Merge Risk:** **⚪ Minimal** · up to `c145c`",
  "-->",
  "",
  "<details>",
  "<summary><strong>Walkthrough</strong></summary>",
  "<dl>",
  "<dd>",
  "<br>",
  "",
  "|Layer / File(s)|Summary|",
  "|:---|:---|",
  "|**Carry and render provider icon URLs** <br> `modelOptions.ts`|Model options retain URLs.|",
  "",
  "</dd>",
  "</dl>",
  "</details>",
  "",
  "<details>",
  '<summary><strong>Pre-merge checks: <sup><picture><img src="https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-counter-passed-14-v2.svg" width="14" height="14" align="middle" alt="Passed" title="Passed"></picture></sup> 4</strong></summary>',
  "</details>",
  "",
  "<h6>",
  "<details>",
  '<summary><strong><picture><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/info.svg" width="12" height="12" align="absmiddle" alt=""></picture> Recent review info</strong></summary>',
  "</details>",
  "</h6>",
].join("\n");

const MACROSCOPE_APPROVAL_REVIEW = [
  "<!-- Macroscope (Approvability) review body marker -->",
  "<!-- MURMUR_IGNORE -->",
  '<!-- macroscope-meta: {"kind":"approvability"} -->',
].join("\n");

const MACROSCOPE_COMMENT = [
  "<!-- MURMUR_IGNORE -->",
  "#### Approvability",
  "",
  "**Verdict:** Approved at `3dc8291`",
  "",
  "<sup>You can add or adjust custom eligibility rules. [Learn more](https://docs.macroscope.com/approvability).</sup>",
  '<!-- macroscope-meta: {"kind":"approvability"} -->',
].join("\n");

describe("forgeMarkdownWithHtml", () => {
  it("converts CodeRabbit bot HTML into clean Markdown without raw tags", () => {
    const result = forgeMarkdownWithHtml(CODERABBIT_COMMENT);

    expect(result).toContain(
      "[Explain Change →](<https://app.coderabbit.ai/change-stack/pingdotgg/t3code/pull/62071?scope=abc&cs_source=review_comment>)",
    );
    expect(result).toContain("> **Run configuration**");
    expect(result).toContain(
      "> - **Repository**: [pingdotgg/t3code](<https://github.com/pingdotgg/t3code>)",
    );
    expect(result).toContain("> - [ ] Trigger review");
    expect(result).toContain("**Merge Risk:** **Minimal** · previous review `c145c`");
    expect(result).toContain("**Walkthrough**");
    expect(result).toContain(
      "|**Carry and render provider icon URLs** &#10; `modelOptions.ts`|Model options retain URLs.|",
    );
    expect(result).toContain("**Pre-merge checks: Passed 4**");
    expect(result).toContain("**Recent review info**");

    // No raw HTML tags or comments should leak into the rendered markdown.
    expect(result).not.toMatch(
      /<!--|<\/?(?:a|picture|source|img|details|summary|dl|dd|strong|code|sup|br|h6)\b/i,
    );
    // Multiline HTML comment containing backticks must be stripped cleanly.
    expect(result).not.toContain("final_review_risk_label");
    expect(result).not.toContain("up to `c145c`");
    // No broken leading whitespace inside bold markers.
    expect(result).not.toContain("** Run configuration**");
    expect(result).not.toContain("** Minimal**");
  });

  it("strips Macroscope metadata comments and superscript wrappers", () => {
    expect(forgeMarkdownWithHtml(MACROSCOPE_APPROVAL_REVIEW)).toBe("");
    expect(hasVisibleForgeMarkdown(MACROSCOPE_APPROVAL_REVIEW)).toBe(false);

    const comment = forgeMarkdownWithHtml(MACROSCOPE_COMMENT);
    expect(comment).toBe(
      [
        "#### Approvability",
        "",
        "**Verdict:** Approved at `3dc8291`",
        "",
        "You can add or adjust custom eligibility rules. [Learn more](https://docs.macroscope.com/approvability).",
      ].join("\n"),
    );
    expect(hasVisibleForgeMarkdown(MACROSCOPE_COMMENT)).toBe(true);
  });

  it("leaves fenced code blocks, inline code, autolinks, and TypeScript generics untouched", () => {
    const markdown = [
      "See <https://example.com> and <user@example.com> with `Map<string, ModelOption>`.",
      "",
      'Inline `<!-- keep --> <a href="https://x">tag</a>` stays literal.',
      "",
      "```html",
      "<!-- keep fenced -->",
      '<a href="https://example.com"><picture><img src="a.svg" alt="x"></picture></a>',
      "```",
      "",
      "Pass <ModelOption> and <T extends Foo> through unchanged.",
    ].join("\n");

    expect(forgeMarkdownWithHtml(markdown)).toBe(markdown);
  });

  it("keeps anchor text unlinked for unsafe hrefs and places bold outside link labels", () => {
    expect(forgeMarkdownWithHtml('Run <a href="javascript:alert(1)">this</a> now')).toBe(
      "Run this now",
    );
    expect(
      forgeMarkdownWithHtml('<a href="https://example.com/docs"><strong>Docs</strong></a>'),
    ).toBe("**[Docs](<https://example.com/docs>)**");
    expect(forgeMarkdownWithHtml('<a href="https://example.com">\n  Line 1<br>Line 2\n</a>')).toBe(
      "[Line 1 Line 2](<https://example.com>)",
    );
  });

  it("preserves non-icon images and treats media-only comments as visible", () => {
    const screenshot = '<img width="260" alt="Before" src="https://example.com/before.png" />';
    expect(forgeMarkdownWithHtml(screenshot)).toBe("![Before](<https://example.com/before.png>)");
    expect(hasVisibleForgeMarkdown(screenshot)).toBe(true);
    expect(hasVisibleForgeMarkdown('<video src="https://example.com/demo.mp4"></video>')).toBe(
      true,
    );
  });

  it("preserves <br> line breaks inside GFM table cells and outside tables", () => {
    const table = ["| Status | Notes |", "| --- | --- |", "| Done | A<br/>B</BR >C |"].join("\n");
    expect(forgeMarkdownWithHtml(table)).toBe(
      ["| Status | Notes |", "| --- | --- |", "| Done | A&#10;B&#10;C |"].join("\n"),
    );
    expect(forgeMarkdownWithHtml("Line one</br>line two")).toBe("Line one  \nline two");
  });

  it("strips HTML comments without disturbing HTML media tables", () => {
    const withTable =
      '<!-- bot-meta -->\n<table><tr><td><img src="https://example.com/a.png" width="260"></td></tr></table>';
    expect(stripHtmlComments(withTable)).toBe(
      '<table><tr><td><img src="https://example.com/a.png" width="260"></td></tr></table>',
    );
  });
});
