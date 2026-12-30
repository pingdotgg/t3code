import { describe, expect, it } from "vite-plus/test";

import { markdownWithLineDirections } from "./markdownLineDirection.ts";

const LRM = "\u200e\u200f\u200e";
const RLM = "\u200f\u200e\u200f";

describe("markdownWithLineDirections", () => {
  it.each([
    {
      name: "marks each line, and one without letters continues the line above",
      markdown: "السلام عليكم\nerror TS2322\n12:5\nReact مكتبة جميلة جدا",
      marked: `${RLM}السلام عليكم\n${LRM}error TS2322\n${LRM}12:5\n${RLM}React مكتبة جميلة جدا`,
    },
    {
      name: "keeps emphasis, links and hard breaks",
      markdown: "**مرحبا بك**\\\n  _hello_ there\n[موقع](https://a.dev)\n`npm i` now",
      marked: `**${RLM}مرحبا بك**\\\n  _${LRM}hello_ there\n${RLM}[موقع](https://a.dev)\n${LRM}\`npm i\` now`,
    },
    {
      name: "keeps a bare address that opens a line a link",
      markdown: "مرحبا\nwww.a.dev/b_c works",
      marked: `${RLM}مرحبا\n${LRM}[www.a.dev/b\\_c](<http://www.a.dev/b_c>) works`,
    },
    {
      name: "leaves lists, code and paragraphs of one direction",
      markdown: "مرحبا\nشكرا\n\nHello\n\n- مرحبا\n- Hello\n\n```\nمرحبا\nHello\n```",
      marked: "مرحبا\nشكرا\n\nHello\n\n- مرحبا\n- Hello\n\n```\nمرحبا\nHello\n```",
    },
  ])("$name", ({ markdown, marked }) => {
    expect(markdownWithLineDirections(markdown)).toBe(marked);
  });
});
