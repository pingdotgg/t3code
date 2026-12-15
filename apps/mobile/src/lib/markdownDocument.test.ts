import { describe, expect, it } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import { markdownForNativeRendering } from "./markdownDocument";
const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);

describe("bare URLs next to CJK text", () => {
  it.each([
    [
      "参考链接：https://github.com/pingdotgg/t3code",
      "参考链接：<https://github.com/pingdotgg/t3code>",
    ],
    [
      "详见 https://github.com/pingdotgg/t3code，这里有说明",
      "详见 <https://github.com/pingdotgg/t3code>，这里有说明",
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each(["Control: see https://github.com/pingdotgg/t3code here", "参考：<https://example.com>"])(
    "are left alone when md4c already decides them: %s",
    (markdown) => {
      expect(render(markdown)).toBe(markdown);
    },
  );
});

describe("a video embed followed by a size block", () => {
  it("gets a paragraph of its own, so it is a block and not an inline image", () => {
    const video = "![Demo](https://example.org/demo.mp4)";
    expect(render(`Before\n${video}{width=640 height=360}\nAfter`)).toBe(
      `Before\n\n${video}\n\n{width=640 height=360}\nAfter`,
    );
    const image = "![Shot](https://example.org/shot.png){width=640}";
    expect(render(image)).toBe(image);
  });
});
