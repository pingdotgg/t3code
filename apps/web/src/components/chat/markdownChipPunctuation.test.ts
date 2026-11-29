import { describe, expect, it } from "vite-plus/test";

import { rehypeChipPunctuation } from "./markdownChipPunctuation";

const text = (value: string) => ({ type: "text", value });
const element = (tagName: string, children: object[]) => ({
  type: "element",
  tagName,
  properties: {} as Record<string, unknown>,
  children,
});

function paired(block: ReturnType<typeof element>) {
  rehypeChipPunctuation()({ type: "root", children: [block] });
  return block.children;
}

describe("rehypeChipPunctuation", () => {
  it.each([
    ["See ", "... next", "...", " next"],
    ["请查看 ", "。然后", "。", "然后"],
    ["请查看（", "），继续", "），", "继续"],
  ])(
    "pairs a link with the punctuation that follows it (%s%s)",
    (before, after, punctuation, rest) => {
      const link = element("a", [text("a.ts")]);
      expect(paired(element("p", [text(before), link, text(after)]))).toEqual([
        text(before),
        expect.objectContaining({ tagName: "span", children: [link, text(punctuation)] }),
        text(rest),
      ]);
    },
  );

  it("leaves code blocks alone", () => {
    const children = [element("code", [text("a.ts")]), text(".")];
    expect(paired(element("pre", [...children]))).toEqual(children);
  });
});
