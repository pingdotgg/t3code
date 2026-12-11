import { describe, expect, it } from "vitest";

import {
  applyInlineMarks,
  extractHastInlineText,
  reshapeProseParagraph,
  splitChunks,
  splitClauses,
  splitSentences,
  tokenizeHighlight,
  wrapLine,
} from "./codeshape";

describe("codeshape", () => {
  it("keeps abbreviations inside sentences while splitting real boundaries", () => {
    const sentences = splitSentences(
      "Dr. Smith met J. Doe at 3:30 p.m. in the U.S. They discussed e.g. caching. Next they shipped it.",
    );
    expect(sentences).toEqual([
      "Dr. Smith met J. Doe at 3:30 p.m. in the U.S. They discussed e.g. caching.",
      "Next they shipped it.",
    ]);
  });

  it("extracts long parentheticals as comment chunks and keeps short ones inline", () => {
    const chunks = splitChunks(
      "We kept the default (v1) because the pipeline (which runs deterministically in the browser) needs no server.",
    );
    expect(chunks).toEqual([
      { text: "We kept the default (v1) because the pipeline", comment: false },
      { text: "(which runs deterministically in the browser)", comment: true },
      { text: "needs no server.", comment: false },
    ]);
  });

  it("indents subordinators deeper than coordinators", () => {
    const clauses = splitClauses(
      "The renderer parses markdown locally because the user expects instant updates and the cache stays bounded.",
    );
    expect(clauses.length).toBeGreaterThanOrEqual(2);
    expect(clauses[0]?.depth).toBe(0);
    expect(clauses[1]?.depth).toBe(1);
    expect(clauses[1]?.text.startsWith("because")).toBe(true);
  });

  it("prefers breaking before soft words near wrap width", () => {
    const lines = wrapLine("We store all snippets in the browser storage layer", 24);
    expect(lines[1]?.startsWith("in ")).toBe(true);
  });

  it("classifies joiners, negations, acronyms, numbers, quotes, and URLs", () => {
    const tokens = tokenizeHighlight(
      'However we never ship "draft" NASA 42% at https://example.com today',
      true,
    );
    const byText = new Map(tokens.map((token) => [token.text, token.cls]));
    expect(byText.get("However")).toBe("k");
    expect(byText.get("never")).toBe("ng");
    expect(byText.get('"draft"')).toBe("s");
    expect(byText.get("NASA")).toBe("ac");
    expect(byText.get("42%")).toBe("nu");
    expect(byText.get("https://example.com")).toBe("u");
  });

  it("reshapes long paragraphs into multiple indented rows", () => {
    const rows = reshapeProseParagraph(
      "When a message contains long prose, reading it line by line is easier because each clause starts on its own indented line (without sending anything to a remote service).",
    );
    expect(rows.length).toBeGreaterThan(2);
    expect(rows.some((row) => row.kind === "comment")).toBe(true);
    expect(rows.some((row) => row.indent > 0)).toBe(true);
  });

  it("preserves bold, italic, inline code, and external link marks across reshaped rows", () => {
    const extracted = extractHastInlineText({
      type: "element",
      tagName: "p",
      children: [
        { type: "text", value: "Use " },
        { type: "element", tagName: "strong", children: [{ type: "text", value: "bold text" }] },
        { type: "text", value: " and " },
        { type: "element", tagName: "em", children: [{ type: "text", value: "italics" }] },
        { type: "text", value: " because " },
        { type: "element", tagName: "code", children: [{ type: "text", value: "ChatMarkdown" }] },
        { type: "text", value: " links to " },
        {
          type: "element",
          tagName: "a",
          properties: { href: "https://example.com" },
          children: [{ type: "text", value: "docs" }],
        },
        { type: "text", value: " cleanly." },
      ],
    });
    const rows = reshapeProseParagraph(extracted.text);
    const styled = applyInlineMarks(extracted.text, rows, extracted.marks);
    const allSpans = styled.flatMap((row) => row.spans);

    expect(allSpans.some((s) => s.text === "bold" && s.style.bold)).toBe(true);
    expect(allSpans.some((s) => s.text === "italics" && s.style.italic)).toBe(true);
    expect(allSpans.some((s) => s.text === "ChatMarkdown" && s.style.code)).toBe(true);
    expect(
      allSpans.some((s) => s.text === "docs" && s.style.href === "https://example.com"),
    ).toBe(true);
  });

  it("merges multi-word inline code spans into one continuous pill per row", () => {
    const extracted = extractHastInlineText({
      type: "element",
      tagName: "p",
      children: [
        { type: "text", value: "Blockers with " },
        {
          type: "element",
          tagName: "code",
          children: [{ type: "text", value: "what you saw -> evidence" }],
        },
        { type: "text", value: "." },
      ],
    });
    const rows = reshapeProseParagraph(extracted.text);
    const styled = applyInlineMarks(extracted.text, rows, extracted.marks);
    const codeSpans = styled.flatMap((row) => row.spans).filter((span) => span.style.code);
    expect(codeSpans).toHaveLength(1);
    expect(codeSpans[0]?.text).toBe("what you saw -> evidence");
  });
});
