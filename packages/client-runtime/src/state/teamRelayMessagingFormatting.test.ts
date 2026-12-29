import { describe, expect, it } from "vite-plus/test";

import {
  applyMessagingFormat,
  insertMentionTrigger,
  messageMarkdown,
} from "./teamRelayMessagingFormatting.ts";

describe("applyMessagingFormat", () => {
  it("wraps selected text with bold, italic, strike, and inline code", () => {
    expect(applyMessagingFormat("hello world", { start: 6, end: 11 }, "bold")).toEqual({
      text: "hello **world**",
      selection: { start: 8, end: 13 },
    });
    expect(applyMessagingFormat("hello world", { start: 0, end: 5 }, "italic")).toEqual({
      text: "*hello* world",
      selection: { start: 1, end: 6 },
    });
    expect(applyMessagingFormat("old text", { start: 0, end: 3 }, "strike")).toEqual({
      text: "~~old~~ text",
      selection: { start: 2, end: 5 },
    });
    expect(applyMessagingFormat("run npm", { start: 4, end: 7 }, "code")).toEqual({
      text: "run `npm`",
      selection: { start: 5, end: 8 },
    });
  });

  it("toggles wrapping off when already wrapped", () => {
    expect(applyMessagingFormat("hello **world**", { start: 8, end: 13 }, "bold")).toEqual({
      text: "hello world",
      selection: { start: 6, end: 11 },
    });
  });

  it("inserts a link with the URL selected", () => {
    expect(applyMessagingFormat("see docs", { start: 4, end: 8 }, "link")).toEqual({
      text: "see [docs](https://)",
      selection: { start: 11, end: 19 },
    });
  });

  it("prefixes every line in the selection for bulleted and numbered lists", () => {
    expect(applyMessagingFormat("one\ntwo", { start: 0, end: 7 }, "bulletList")).toEqual({
      text: "- one\n- two",
      selection: { start: 2, end: 11 },
    });
    expect(applyMessagingFormat("one\ntwo", { start: 0, end: 7 }, "numberedList")).toEqual({
      text: "1. one\n2. two",
      selection: { start: 3, end: 13 },
    });
  });

  it("inserts a fenced code block on a new line when needed", () => {
    expect(applyMessagingFormat("example:", { start: 8, end: 8 }, "codeBlock")).toEqual({
      text: "example:\n```\ncode\n```",
      selection: { start: 13, end: 17 },
    });
  });

  it("inserts a mention trigger with leading whitespace when after a word", () => {
    expect(insertMentionTrigger("hey", { start: 3, end: 3 })).toEqual({
      text: "hey @",
      selection: { start: 5, end: 5 },
    });
    expect(insertMentionTrigger("", { start: 0, end: 0 })).toEqual({
      text: "@",
      selection: { start: 1, end: 1 },
    });
  });
});

describe("messageMarkdown", () => {
  it("never leaves image syntax or raw HTML media tags, even across odd backticks", () => {
    for (const text of [
      "![x](https://a.test/p.png)",
      "a ``` b ![x](https://a.test/p.png)",
      "\\` ![x][ref] `",
    ]) {
      expect(messageMarkdown(text)).not.toContain("![");
    }
    for (const text of [
      'hi <img src="https://a.test/p.png">',
      '<IMG\nSRC="https://a.test/p.png">',
      "<img/x='@a.b>' src=https://evil.test/p.png>",
      `hi <img/x='@a.b>' src="https://evil.test/p.png"> there`,
      "<img/src=//evil.test/p.png?@a.b>",
      '<video src="https://a.test/v.mp4">',
      "!<b></b>[x](https://a.test/p.png)",
      "!<!-- -->[x](https://a.test/p.png)",
      "hi !<!--@a.b> -->[x](https://evil.test/p.png)",
      "<!--@a.b>-->!<!--@a.b>-->[x](https://evil.test/p.png)",
      "<!x@a.b>!<x@a.b>[x](https://evil.test/p.png)",
      "<?@a.b>!<https://a>[x](https://evil.test/p.png)",
      "`!<b></b>[x](https://a.test/p.png)",
    ]) {
      expect(messageMarkdown(text)).not.toMatch(/<(?:!--|[!?]|\/?(?:img|video|b)\b)/i);
    }
    expect(messageMarkdown("!`src/a.png`")).not.toContain("!`");
    expect(
      messageMarkdown(
        "**bold**, [a link](https://a.test), <https://a.test/x>, <mailto:a@b.test>, <a.b+c@b.test>, 1 < 2",
      ),
    ).toBe(
      "**bold**, [a link](https://a.test), <https://a.test/x>, <mailto:a@b.test>, <a.b+c@b.test>, 1 < 2",
    );
  });
});
