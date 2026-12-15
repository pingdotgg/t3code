import { describe, expect, it } from "@effect/vitest";

import { hasUnwritableWiki, markdownToWiki, wikiToMarkdown } from "./wiki.ts";

const MARKDOWN = [
  "# Crash on launch",
  "Opens **then** *dies* ~~quietly~~ with `code`, see [the log](https://logs.test/1).",
  "- first\n- second\n  1. nested",
  "```ts\nconst a = 1;\n```",
  "> quoted",
  "| a | b |\n| --- | --- |\n| 1 | 2 |",
  "---",
  "Line one\\\nline two",
].join("\n\n");

const WIKI = [
  "h1. Crash on launch",
  "Opens *then* _dies_ -quietly- with {{code}}, see [the log|https://logs.test/1].",
  "* first\n* second\n*# nested",
  "{code:ts}\nconst a = 1;\n{code}",
  "{quote}\nquoted\n{quote}",
  "||a||b||\n|1|2|",
  "----",
  "Line one\nline two",
].join("\n\n");

describe("wiki", () => {
  it("writes markdown as wiki markup and reads it back unchanged", () => {
    expect(markdownToWiki(MARKDOWN)).toBe(WIKI);
    expect(wikiToMarkdown(WIKI)).toBe(MARKDOWN);
  });

  it("keeps a Mermaid diagram in the unlabelled block Jira accepts", () => {
    const wiki = "{code}\nflowchart LR\n  A --> B\n{code}";
    const markdown = "```mermaid\nflowchart LR\n  A --> B\n```";
    expect(wikiToMarkdown(wiki)).toBe(markdown);
    expect(wikiToMarkdown(wiki.replaceAll("code", "noformat"))).toBe(markdown);
    expect(markdownToWiki(markdown)).toBe(wiki);
  });

  it("reads what people write in Jira", () => {
    expect(
      wikiToMarkdown(
        [
          "h2. Steps",
          "# open [https://a.test]",
          "# ask [~jdoe], a well-known snake_case-fan",
          "{noformat}\n*raw*\n{noformat}",
          "{color:red}urgent{color} !shot.png|thumbnail!",
          "|plain|[cell|https://a.test/x]|",
        ].join("\n"),
      ),
    ).toBe(
      [
        "## Steps",
        "1. open <https://a.test>",
        "1. ask @jdoe, a well-known snake_case-fan",
        "",
        "```\n*raw*\n```",
        "",
        "urgent _(attachment, open in Jira to view)_",
        "|  |  |",
        "| --- | --- |",
        "| plain | [cell](https://a.test/x) |",
      ].join("\n"),
    );
  });

  it("keeps text that only looks like the other notation's markup", () => {
    // Wiki text markdown would read as syntax stays literal, and survives an edit.
    for (const wiki of ["2*3*4 and a_b_c", "1. not a list", "> not a quote", "C:\\Users"])
      expect(markdownToWiki(wikiToMarkdown(wiki))).toBe(wiki);
    // Markdown text Jira would read as markup is escaped, and reads back the same.
    for (const markdown of [
      "a -struck- b +under+ c",
      String.raw`H\~2\~O and x^2^`,
      "!shot.png! {name}",
    ])
      expect(wikiToMarkdown(markdownToWiki(markdown))).toBe(markdown);
    expect(markdownToWiki("-struck- and +under+")).toBe(String.raw`\-struck\- and \+under\+`);
    // Marks inside a word need Jira's braced form.
    expect(markdownToWiki("**bold**text and a *b* c")).toBe("{*}bold{*}text and a _b_ c");
    expect(wikiToMarkdown("{*}bold{*}text")).toBe("**bold**text");
    expect(wikiToMarkdown(String.raw`one \\ two`)).toBe("one\\\ntwo");
  });

  it("refuses to rewrite text markdown cannot keep", () => {
    expect(hasUnwritableWiki(WIKI)).toBe(false);
    expect(hasUnwritableWiki("{{a{b}c}} and {code}\n{panel}\n{code}")).toBe(false);
    for (const wiki of [
      "{panel:title=x}a{panel}",
      "ask [~jdoe]",
      "!shot.png!",
      "{color:red}a{color}",
      "+underlined+",
      "H~2~O",
      "x^2^",
    ])
      expect(hasUnwritableWiki(wiki)).toBe(true);
  });
});
