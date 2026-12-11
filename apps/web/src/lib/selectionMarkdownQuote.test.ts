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
        cursor: 0,
        markdown: "Selected text",
        richText: true,
      }),
    ).toEqual({
      start: 0,
      text: "> Selected text\n",
      cursor: "> Selected text\n".length,
    });

    expect(
      buildMarkdownQuoteInsertion({
        prompt: "",
        cursor: 0,
        markdown: "Selected text",
        richText: false,
      }),
    ).toEqual({
      start: 0,
      text: "> Selected text\n\n",
      cursor: "> Selected text\n\n".length,
    });
  });

  it("separates consecutive quotes so they do not merge into one blockquote", () => {
    const rich = buildMarkdownQuoteInsertion({
      prompt: "> First quote\n",
      cursor: "> First quote\n".length,
      markdown: "Second quote",
      richText: true,
    });
    expect(rich).toEqual({
      start: "> First quote\n".length,
      text: "\n> Second quote\n",
      cursor: "> First quote\n\n> Second quote\n".length,
    });

    const plain = buildMarkdownQuoteInsertion({
      prompt: "> First quote\n\n",
      cursor: "> First quote\n\n".length,
      markdown: "Second quote",
      richText: false,
    });
    expect(plain).toEqual({
      start: "> First quote\n\n".length,
      text: "> Second quote\n\n",
      cursor: "> First quote\n\n> Second quote\n\n".length,
    });
  });

  it("separates from surrounding prose when inserting after or before text", () => {
    expect(
      buildMarkdownQuoteInsertion({
        prompt: "Look at this:",
        cursor: "Look at this:".length,
        markdown: "Quoted line",
        richText: true,
      }),
    ).toEqual({
      start: "Look at this:".length,
      text: "\n> Quoted line\n",
      cursor: "Look at this:\n> Quoted line\n".length,
    });

    expect(
      buildMarkdownQuoteInsertion({
        prompt: "IntroOutro",
        cursor: 5,
        markdown: "Middle",
        richText: true,
      }),
    ).toEqual({
      start: 5,
      text: "\n> Middle\n\n",
      cursor: "Intro\n> Middle\n\n".length,
    });
  });

  it("inserts outside an enclosing closed or unclosed fenced code block", () => {
    const closed = "```ts\nconst x = 1;\n```\nAfter";
    expect(
      buildMarkdownQuoteInsertion({
        prompt: closed,
        cursor: "```ts\nconst ".length,
        markdown: "Quoted line",
        richText: true,
      }),
    ).toEqual({
      start: "```ts\nconst x = 1;\n```".length,
      text: "\n> Quoted line\n",
      cursor: "```ts\nconst x = 1;\n```\n> Quoted line\n\n".length,
    });

    const unclosed = "```ts\nconst x = 1;";
    expect(
      buildMarkdownQuoteInsertion({
        prompt: unclosed,
        cursor: "```ts\nconst ".length,
        markdown: "Quoted line",
        richText: true,
      }),
    ).toEqual({
      start: unclosed.length,
      text: "\n```\n> Quoted line\n",
      cursor: `${unclosed}\n\`\`\`\n> Quoted line\n`.length,
    });
  });
});
