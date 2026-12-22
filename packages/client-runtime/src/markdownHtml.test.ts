import { describe, expect, it } from "vite-plus/test";

import { markdownWithHtml } from "./markdownHtml.ts";

describe("markdownWithHtml", () => {
  it.each([
    ["Limit 10<sup>6</sup> requests", "Limit 10⁶ requests"],
    ["H<sub>2</sub>O at 10<sup>-6</sup>", "H₂O at 10⁻⁶"],
    ["10<sup>&#54;</sup>", "10⁶"],
    ["| a |\n| - |\n| 10<sup>6</sup> |", "| a |\n| - |\n| 10⁶ |"],
    ["<p>Limit 10<sup>6</sup> requests</p>", "\n\nLimit 10⁶ requests\n\n"],
  ])("keeps the script of %j apart from its base", (markdown, expected) => {
    expect(markdownWithHtml(markdown)).toBe(expected);
  });

  it("keeps only the text of a script that has no base", () => {
    expect(markdownWithHtml("<sup>Reviewed by a bot</sup>")).toBe("Reviewed by a bot");
    expect(markdownWithHtml("Total <sup>6</sup>")).toBe("Total 6");
  });

  it("adds nothing around a script that is not digits", () => {
    expect(markdownWithHtml("x<sup>n</sup> and a<sub>max</sub>")).toBe("xn and amax");
    expect(
      markdownWithHtml(
        '<summary>&nbsp;&nbsp;<sub><picture><img alt="Minor" src="https://x.dev/a.svg"></picture></sub> · 1</summary>',
      ),
    ).toBe("\n\n**&nbsp;&nbsp;![Minor](<https://x.dev/a.svg>) · 1**\n\n");
  });

  it("leaves a script written as code literal", () => {
    expect(markdownWithHtml("`10<sup>6</sup>`")).toBe("`10<sup>6</sup>`");
  });

  it.each(["del", "s", "strike"])("keeps the text of <%s> struck through", (tag) => {
    expect(markdownWithHtml(`Then <${tag}>merge now</${tag}> wait`)).toBe(
      "Then ~~merge now~~ wait",
    );
  });
});
