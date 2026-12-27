import { describe, expect, it } from "vite-plus/test";

import { richPasteText } from "./nativeRichTextPaste.ts";

const paste = (text: string, html: string, value = "", at = value.length) =>
  richPasteText({ text, html, value, selection: { start: at, end: at } });

describe("richPasteText", () => {
  it.each([
    {
      // regression: #67114 Chromium writes a copied sentence as styled spans, without format tags
      case: "bold that Chromium writes only as a span style",
      text: "Some bold text",
      html: '<span style="font-weight: 400;">Some </span><span style="font-weight: 700;">bold</span><span style="font-weight: 400;"> text</span>',
      expected: "Some **bold** text",
    },
    {
      case: "indentation written as no-break spaces",
      text: "Try this:\ndef f():\n    if x:\n        return 1",
      html: '<div style="white-space: normal;">Try <b>this</b>:</div><div>def f():</div><div>&nbsp; &nbsp; if x:</div><div>&nbsp; &nbsp; &nbsp; &nbsp; return 1</div>',
      expected: "Try **this**:\ndef f():\n    if x:\n        return 1",
    },
    {
      case: "Google Docs lists, nested beside their item",
      text: "Title\nSome bold\none\ndeep\ntwo",
      html: '<b style="font-weight:normal"><h2><span style="font-weight:400">Title</span></h2><p><span style="font-weight:400;white-space:pre-wrap">Some </span><span style="font-weight:700">bold</span></p><ul>\n<li><p>one</p></li>\n<ul><li><p>deep</p></li></ul><li><p>two</p></li></ul></b>',
      expected: "## Title\n\nSome **bold**\n\n- one\n  - deep\n- two",
    },
    {
      case: "blocks inside a list item and a quote",
      text: "run\na\n\n  b\nnext\nq\nend link",
      html: '<ol start="3"><li><p>run</p><pre>a\n\n  b</pre></li><li>next</li></ol><blockquote><p>q</p></blockquote><p>end <a href="https://example.com/a(b)"><i>link</i></a></p>',
      expected:
        "3. run\n\n   ```\n   a\n\n     b\n   ```\n4. next\n\n> q\n\nend [*link*](https://example.com/a%28b%29)",
    },
    {
      case: "table cells under their headers beside a merged cell",
      text: "A\tB\nx\t1|2\n3",
      html: '<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td rowspan="2">x</td><td>1|2</td></tr><tr><td><code>3</code></td></tr></tbody></table>',
      expected: "| A | B |\n| --- | --- |\n| x | 1\\|2 |\n|  | `3` |",
    },
    {
      case: "Word lists, whose bullets the plain text can write differently",
      text: "Some bold\n•\tone\no\tdeep\n•\ttwo\n4.\tfour",
      html: `<p class=MsoNormal>Some <b>bold</b><o:p></o:p></p>${[
        ["l0 level1 lfo1", "·", "one"],
        ["l0 level2 lfo1", "o", "deep"],
        ["l0 level1 lfo1", "·", "two"],
        ["l1 level1 lfo2", "4.", "four"],
      ]
        .map(
          ([list, marker, text]) =>
            `<p class=MsoListParagraph style='text-indent:-.25in;mso-list:${list}'><![if !supportLists]><span style='font-family:Symbol'><span style='mso-list:Ignore'>${marker}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp; </span></span></span><![endif]>${text}<o:p></o:p></p>`,
        )
        .join("\n")}`,
      expected: "Some **bold**\n\n- one\n  - deep\n- two\n\n4. four",
    },
    {
      case: "only the content the page showed",
      text: "one\ntwo\nA\tB\nx",
      html: '<ul><li>one</li><li style="display:none">omitted</li><li>two</li></ul><table><tr><th>A</th><th>B</th></tr><tr style="display:none"><td>omitted</td></tr></table><pre>x<span style="visibility:hidden">omitted</span></pre>',
      expected: "- one\n- two\n\n| A | B |\n| --- | --- |\n\n```\nx\n```",
    },
    {
      case: "a paste with only a link",
      text: "See docs now",
      html: '<p>See <a href="https://example.com/">docs</a> now</p>',
      expected: "See [docs](https://example.com/) now",
    },
  ])("keeps $case", async ({ text, html, expected }) => {
    expect(await paste(text, html)).toBe(expected);
  });

  it.each([
    {
      case: "is already Markdown",
      text: "**bold** and x",
      html: "<p><strong>bold</strong> and x</p>",
    },
    {
      case: "comes from a code editor that colors its tokens",
      text: "const a = 1;",
      html: '<div style="font-family: Consolas, monospace;white-space: pre;"><div><span style="font-weight: bold;">const</span> a = 1;</div></div>',
    },
    {
      case: "is one label whose look the browser copied",
      text: "Name",
      html: '<span style="font-weight: 600;">Name</span>',
    },
    {
      case: "holds an API key, which the composer finds on its own line",
      text: `keys\nghp_${"aB3dEFgH".repeat(5).slice(0, 36)}`,
      html: `<ul><li>keys</li><li>ghp_${"aB3dEFgH".repeat(5).slice(0, 36)}</li></ul>`,
    },
    {
      case: "would write a sparse table far longer than the text",
      text: "x".repeat(100),
      html: `<table><tr>${"<td colspan=50>x".repeat(100)}${"<tr>".repeat(2798)}</table>`,
    },
    {
      case: "nests deeper than any page",
      text: "x",
      html: `${"<i><div>".repeat(5000)}x`,
    },
  ])("pastes plain text when it $case", async ({ text, html }) => {
    expect(await paste(text, html)).toBe(text);
  });

  it("pastes plain text inside a code block", async () => {
    expect(await paste("bold", "<p><b>bold</b></p>", "```\n\n```", 4)).toBe("bold");
    expect(await paste("bold", "<p><b>bold</b></p>", "```js\n")).toBe("bold");
    expect(await paste("bold", "<p><b>bold</b></p>", "```\n\n```\n")).toBe("**bold**");
  });
});
