import { describe, expect, it } from "@effect/vitest";

import { adfToMarkdown, hasUnwritableContent, markdownToAdf } from "./adf.ts";

const MARKDOWN = [
  "# Crash on launch",
  "Opens **then** *dies* with `EPIPE`, see [the log](https://logs.test/1).",
  "- first\n- second\n  1. nested",
  "```ts\nconst a = 1;\n```",
  "> quoted",
  "- [x] shipped\n- [ ] review",
  "## Release \\#",
  "Line one\\\nline two, [go](https://a.test/a\\)b) and [docs](<https://a.test/a\\\\) b>)",
  "- first\n\n  second\n\n  2. third",
  "| a | b |\n| --- | --- |\n| 1 | 2 |",
  "---",
  // Jira text that only looks like markdown stays literal.
  String.raw`Typed \*stars\*, \_under\_ but snake_case, \~\~gone\~\~, \[box\] \<b> \& a \\ \`tick\``,
  "\\# heading\n\\> quote\n\\- list\n\\+ list\n1\\. list\n2\\) list\n\\=== setext",
  // Code holding backticks gets a longer fence.
  "Run ``a ` b`` or `` `edge` `` or `  padded  `.",
  "````md\n```\nnested\n```\n````",
].join("\n\n");

describe("adf", () => {
  it("writes markdown as a Jira document and reads it back unchanged", () => {
    const document = markdownToAdf(MARKDOWN);
    expect(adfToMarkdown(document)).toBe(MARKDOWN);
    // https://github.com/pingdotgg/t3code/pull/38003#issuecomment-7101618257
    expect(document.content?.find((node) => node.type === "taskList")?.content).toMatchObject([
      { type: "taskItem", attrs: { state: "DONE" }, content: [{ text: "shipped" }] },
      { type: "taskItem", attrs: { state: "TODO" }, content: [{ text: "review" }] },
    ]);
  });

  it("reads what markdown cannot say as text and reports it as unwritable", () => {
    const text = (value: string) => ({ type: "text", text: value });
    const paragraph = (value: string) => ({ type: "paragraph", content: [text(value)] });
    const mention = { type: "mention", attrs: { id: "1", text: "@Theo" } };
    const card = { type: "inlineCard", attrs: { url: "https://acme.atlassian.net/browse/ENG-1" } };
    const status = { type: "status", attrs: { text: "In Progress", color: "blue" } };
    const emoji = { type: "emoji", attrs: { shortName: ":tada:", text: "🎉" } };
    const underlined = { ...text(" today"), marks: [{ type: "underline" }] };
    const mergedHeader = {
      type: "tableHeader",
      attrs: { colspan: 2 },
      content: [paragraph("Both")],
    };
    const document = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            mention,
            text(" see "),
            card,
            text(" is "),
            status,
            text(" "),
            emoji,
            underlined,
          ],
        },
        {
          type: "table",
          content: [
            { type: "tableRow", content: [mergedHeader] },
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [paragraph("1")] },
                { type: "tableCell", content: [paragraph("2")] },
              ],
            },
          ],
        },
        { type: "mediaSingle", content: [{ type: "media", attrs: { id: "m" } }] },
      ],
    };
    expect(adfToMarkdown(document)).toBe(
      [
        "@Theo see https://acme.atlassian.net/browse/ENG-1 is In Progress 🎉 today",
        "| Both |  |\n| --- | --- |\n| 1 | 2 |",
        "_(attachment, open in Jira to view)_",
      ].join("\n\n"),
    );
    // Each of these alone is something a rewrite from markdown would drop or flatten.
    const lossy = [
      mention,
      card,
      status,
      emoji,
      underlined,
      { ...text("red"), marks: [{ type: "textColor", attrs: { color: "#ff0000" } }] },
      { ...text("2"), marks: [{ type: "subsup", attrs: { type: "sup" } }] },
      { ...paragraph("centred"), marks: [{ type: "alignment", attrs: { align: "center" } }] },
      mergedHeader,
      { type: "tableCell", attrs: { rowspan: 2 }, content: [paragraph("tall")] },
    ];
    expect(lossy.filter((node) => !hasUnwritableContent({ type: "doc", content: [node] }))).toEqual(
      [],
    );
    expect(hasUnwritableContent(document)).toBe(true);
    expect(hasUnwritableContent(markdownToAdf(MARKDOWN))).toBe(false);
    expect(adfToMarkdown(null)).toBe("");
  });

  it("maps Jira's built-in Atlassian emoji shortcodes to Unicode while preserving others", () => {
    const emoji = (attrs: Record<string, string>) => ({ type: "emoji", attrs });
    const document = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            emoji({ id: "atlassian-check_mark", shortName: ":check_mark:", text: ":check_mark:" }),
            { type: "text", text: " " },
            emoji({ id: "atlassian-cross_mark", shortName: ":cross_mark:", text: ":cross_mark:" }),
            { type: "text", text: " " },
            emoji({ id: "atlassian-warning", shortName: ":warning:", text: ":warning:" }),
            { type: "text", text: " " },
            emoji({ id: "atlassian-info", shortName: ":info:", text: ":info:" }),
            { type: "text", text: " " },
            emoji({
              id: "atlassian-question_mark",
              shortName: ":question_mark:",
              text: ":question_mark:",
            }),
            { type: "text", text: " " },
            emoji({ id: "atlassian-plus", shortName: ":plus:", text: ":plus:" }),
            { type: "text", text: " " },
            emoji({ id: "atlassian-minus", shortName: ":minus:", text: ":minus:" }),
            { type: "text", text: " " },
            emoji({
              id: "atlassian-light_bulb_on",
              shortName: ":light_bulb_on:",
              text: ":light_bulb_on:",
            }),
            { type: "text", text: " " },
            emoji({
              id: "atlassian-yellow_star",
              shortName: ":yellow_star:",
              text: ":yellow_star:",
            }),
            { type: "text", text: " " },
            emoji({ id: "atlassian-flag_on", shortName: ":flag_on:", text: ":flag_on:" }),
            { type: "text", text: " " },
            emoji({ id: "atlassian-flag_off", shortName: ":flag_off:", text: ":flag_off:" }),
          ],
        },
        {
          type: "paragraph",
          content: [
            // Missing attrs.text or attrs.id still resolves built-in Atlassian shortcodes.
            emoji({ id: "atlassian-check_mark", shortName: ":check_mark:" }),
            { type: "text", text: " " },
            emoji({ shortName: ":cross_mark:", text: ":cross_mark:" }),
            { type: "text", text: " " },
            // Standard Unicode emoji keep their attrs.text.
            emoji({ id: "1f642", shortName: ":slight_smile:", text: "🙂" }),
            { type: "text", text: " " },
            // Unmapped Atlassian emoji and custom site emoji keep their shortcode text.
            emoji({ id: "atlassian-red_star", shortName: ":red_star:", text: ":red_star:" }),
            { type: "text", text: " " },
            emoji({ id: "custom-site-uuid", shortName: ":check_mark:", text: ":check_mark:" }),
          ],
        },
      ],
    };

    expect(adfToMarkdown(document)).toBe(
      ["✅ ❌ ⚠️ ℹ️ ❓ ➕ ➖ 💡 ⭐ 🚩 🏳️", "✅ ❌ 🙂 :red_star: :check_mark:"].join("\n\n"),
    );
    expect(hasUnwritableContent(document)).toBe(true);
  });
});
