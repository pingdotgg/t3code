import { describe, expect, it } from "vite-plus/test";

import { markdownWithWholeDisplayMath } from "./markdownDisplayMath.ts";

describe("markdownWithWholeDisplayMath", () => {
  it.each([
    ["a lone =", "$$\nx_a\n=\ny_b\n$$", "$$\nx_a =\ny_b\n$$"],
    ["a rule", "\\[ x\n---\ny \\]", "\\[ x ---\ny \\]"],
    ["a bullet", "Where $$ x\n- b $$ holds.", "Where $$ x - b $$ holds."],
    ["a greater-than sign", "$$\nx\n> 0\n$$", "$$\nx > 0\n$$"],
    ["CRLF line ends", "$$\r\nx\r\n=\r\ny\r\n$$", "$$\r\nx  =\r\ny\r\n$$"],
    ["a quoted formula", "> $$\n> x\n> =\n> y\n> $$", "> $$\n> x   =\n> y\n> $$"],
    ["a list item", "- So $$\n  x\n  =\n  y\n  $$", "- So $$\n  x   =\n  y\n  $$"],
  ])("joins %s to the line before it", (_name, markdown, whole) => {
    expect(markdownWithWholeDisplayMath(markdown, true)).toBe(whole);
    expect(whole).toHaveLength(markdown.length);
  });

  it.each([
    ["a closer in a code span", "\\[Note] Identity\n=\nEnd with `\\]`."],
    ["a closer in a code span", "$$ in Bash\n=\nPrint the PID with `echo $$`."],
    ["a formula in a code block", "```latex\n$$\nx\n=\ny\n$$\n```"],
    ["an unclosed formula", "$$\nx\n=\ny"],
    ["delimiters in two paragraphs", "Costs $$\n\nTitle\n=\n\nmore $$"],
    ["an escaped opener", "a \\\\[2pt]\n=\nb \\]"],
    ["a TeX comment", "$$\nx % note\n=\ny\n$$"],
    ["a heading", "# Title \\[ x\n=\ny \\]"],
  ])("leaves %s as written", (_name, markdown) => {
    expect(markdownWithWholeDisplayMath(markdown, true)).toBe(markdown);
  });

  it("leaves a parser with math blocks the formulas it already reads", () => {
    expect(markdownWithWholeDisplayMath("$$\nx\n=\ny\n$$", false)).toBe("$$\nx\n=\ny\n$$");
    expect(markdownWithWholeDisplayMath("\\[\nx\n=\ny\n\\]", false)).toBe("\\[\nx\n=\ny\n\\]");
    expect(markdownWithWholeDisplayMath("\\[ x\n=\ny \\]", false)).toBe("\\[ x =\ny \\]");
  });
});
