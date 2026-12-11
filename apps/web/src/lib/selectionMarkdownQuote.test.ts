import { describe, expect, it } from "vite-plus/test";

import { buildMarkdownQuoteInsertion, formatMarkdownBlockquote } from "./selectionMarkdownQuote";

describe("formatMarkdownBlockquote", () => {
  it("prefixes every line including blank interior paragraphs", () => {
    expect(formatMarkdownBlockquote("First line\r\n\r\nSecond line\nThird line")).toBe(
      "> First line\n> \n> Second line\n> Third line",
    );
  });

  it("preserves nested quotes and leading indentation while stripping empty boundary lines", () => {
    expect(formatMarkdownBlockquote("  \n> Already quoted\n  ")).toBe("> > Already quoted");
    expect(formatMarkdownBlockquote("    if ready:\n        run()")).toBe(
      ">     if ready:\n>         run()",
    );
  });

  it("returns empty string for whitespace-only input", () => {
    expect(formatMarkdownBlockquote("   \n\t  ")).toBe("");
  });
});

describe("buildMarkdownQuoteInsertion", () => {
  it("inserts at the start of an empty composer with caret below in rich-text and plain-text modes", () => {
    expect(
      buildMarkdownQuoteInsertion({
        prompt: "",
        rangeStart: 0,
        rangeEnd: 0,
        markdown: "Selected text",
        richText: true,
      }),
    ).toEqual({
      text: "> Selected text\n",
      cursor: "> Selected text\n".length,
    });

    expect(
      buildMarkdownQuoteInsertion({
        prompt: "",
        rangeStart: 0,
        rangeEnd: 0,
        markdown: "Selected text",
        richText: false,
      }),
    ).toEqual({
      text: "> Selected text\n\n",
      cursor: "> Selected text\n\n".length,
    });
  });

  it("separates consecutive quotes so they do not merge into one blockquote", () => {
    const rich = buildMarkdownQuoteInsertion({
      prompt: "> First quote\n",
      rangeStart: "> First quote\n".length,
      rangeEnd: "> First quote\n".length,
      markdown: "Second quote",
      richText: true,
    });
    expect(rich).toEqual({
      text: "\n> Second quote\n",
      cursor: "> First quote\n\n> Second quote\n".length,
    });

    const plain = buildMarkdownQuoteInsertion({
      prompt: "> First quote\n\n",
      rangeStart: "> First quote\n\n".length,
      rangeEnd: "> First quote\n\n".length,
      markdown: "Second quote",
      richText: false,
    });
    expect(plain).toEqual({
      text: "> Second quote\n\n",
      cursor: "> First quote\n\n> Second quote\n\n".length,
    });
  });

  it("separates from surrounding prose when inserting after or before text", () => {
    expect(
      buildMarkdownQuoteInsertion({
        prompt: "Look at this:",
        rangeStart: "Look at this:".length,
        rangeEnd: "Look at this:".length,
        markdown: "Quoted line",
        richText: true,
      }),
    ).toEqual({
      text: "\n> Quoted line\n",
      cursor: "Look at this:\n> Quoted line\n".length,
    });

    expect(
      buildMarkdownQuoteInsertion({
        prompt: "IntroOutro",
        rangeStart: 5,
        rangeEnd: 5,
        markdown: "Middle",
        richText: true,
      }),
    ).toEqual({
      text: "\n> Middle\n\n",
      cursor: "Intro\n> Middle\n\n".length,
    });
  });
});
