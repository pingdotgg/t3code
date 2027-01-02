import { describe, expect, it } from "vite-plus/test";

import { markdownWithWholeDisplayMath } from "./markdownDisplayMath.ts";

describe("markdownWithWholeDisplayMath", () => {
  it.each([
    ["a lone =", "$$\nx_a\n=\ny_b\n$$", "$$\nx_a =\ny_b\n$$"],
    ["a lone -", "Where \\[ x\n-\ny \\] holds.", "Where \\[ x -\ny \\] holds."],
    ["CRLF line ends", "$$\r\nx\r\n=\r\ny\r\n$$", "$$\r\nx  =\r\ny\r\n$$"],
    ["an indented formula", "- So:\n  $$\n  x\n  =\n  y\n  $$", "- So:\n  $$\n  x   =\n  y\n  $$"],
    ["a lone = after a literal percent", "$$\n50\\%\n=\ny\n$$", "$$\n50\\% =\ny\n$$"],
    ["a lone = after a comment", "$$\nx % note\n=\ny\n$$", "$$\nx        =\ny\n$$"],
  ])("joins %s to the line before it", (_name, markdown, whole) => {
    expect(markdownWithWholeDisplayMath(markdown, true)).toBe(whole);
    expect(whole).toHaveLength(markdown.length);
  });

  it.each([
    ["a closer in a code span", "\\[Note] Identity\n=\nEnd with `\\]`."],
    ["a formula in a code block", "```latex\n$$\nx\n=\ny\n$$\n```"],
    ["a code block between delimiters", "Delimiters are \\[ and\n```txt\nx\n=\ny\n```\nthen \\]"],
    ["a code block between delimiters", "$$\n~~~sh\necho hello\n=\n~~~\n$$"],
    ["literal dollars around a heading", "The meaning of $$\n=\nIn Bash, $$ expands to the PID."],
    ["literal dollars around a heading", "$$ in Bash\n=\nUse $$ here"],
    ["a long underline", "$$\nThe meaning\n=====\nIn Bash\n$$"],
    ["a rule", "\\[ x\n---\ny \\]"],
    ["list items ending in a delimiter", "- Shell PID: $$\n- Subshell PID: $$"],
    ["list items around a heading", "$$\n- Sakura\n=\n- Nobu\n$$"],
    ["a numbered item between delimiters", "\\[ a\n1. Title\n=\nmore \\]"],
    ["a quote between delimiters", "$$\nx\n> y\n=\nz\n$$"],
    ["a quoted formula", "> $$\n> x\n> =\n> y\n> $$"],
    ["a bullet-like line", "$$\nx\n- b\n$$"],
    ["an unclosed formula", "$$\nx\n=\ny"],
    ["delimiters in two paragraphs", "$$\n\nTitle\n=\n\n$$"],
    ["an escaped opener", "a \\\\[2pt]\n=\nb \\]"],
    ["a heading", "# Title \\[ x\n=\ny \\]"],
  ])("leaves %s as written", (_name, markdown) => {
    expect(markdownWithWholeDisplayMath(markdown, true)).toBe(markdown);
  });

  it("leaves a parser with math blocks the formulas it already reads", () => {
    expect(markdownWithWholeDisplayMath("$$\nx\n=\ny\n$$", false)).toBe("$$\nx\n=\ny\n$$");
    expect(markdownWithWholeDisplayMath("\\[\nx\n=\ny\n\\]", false)).toBe("\\[\nx\n=\ny\n\\]");
    expect(markdownWithWholeDisplayMath("\\[ x\n=\ny \\]", false)).toBe("\\[ x =\ny \\]");
    const item = "- \\[\n  -\n  y\n  \\]\n  Next step\n  =========";
    expect(markdownWithWholeDisplayMath(item, false)).toBe(item);
    // `2.` is prose after `text` but a list item elsewhere, so its opener stays alone.
    expect(markdownWithWholeDisplayMath("text\n2. \\[\n-\nx\n=\ny\n\\]", false)).toBe(
      "text\n2. \\[\n-\nx =\ny\n\\]",
    );
  });

  it("keeps the line break that ends a TeX comment for a parser that reads it", () => {
    const whole = markdownWithWholeDisplayMath("\\[ x % note\n=\ny % note\n-\nz \\]", false);
    expect(whole).toBe("\\[ x % note\n= y % note\n -z \\]");
    expect(markdownWithWholeDisplayMath("\\[ \\text{50\\%\n-\n60\\%} \\]", false)).toBe(
      "\\[ \\text{50\\% -\n60\\%} \\]",
    );
  });
});
