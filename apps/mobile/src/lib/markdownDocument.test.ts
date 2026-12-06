import { describe, expect, it } from "vite-plus/test";

import { resolveNativeMarkdownTypography } from "./appearancePreferences";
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

describe("resolveNativeMarkdownTypography", () => {
  it("resolves default, relaxed, and spacious reply spacing metrics", () => {
    const defaultTypography = resolveNativeMarkdownTypography(16);
    expect(defaultTypography).toEqual({
      fontSize: 16,
      lineHeight: 23,
      codeLineHeight: 23,
      paragraphSpacing: 8,
      headingMarginTop: 8,
      headingMarginBottom: 8,
      blockMarginBottom: 12,
      headingFontSizes: [21, 19, 17, 15, 15, 15],
    });
    expect("listItemSpacing" in defaultTypography).toBe(false);

    expect(
      resolveNativeMarkdownTypography(16, {
        lineSpacing: "relaxed",
        paragraphSpacing: "relaxed",
      }),
    ).toMatchObject({
      fontSize: 16,
      lineHeight: 28,
      codeLineHeight: 23,
      paragraphSpacing: 18,
      listItemSpacing: 6,
      headingMarginTop: 10,
      headingMarginBottom: 10,
      blockMarginBottom: 18,
    });

    expect(
      resolveNativeMarkdownTypography(16, {
        lineSpacing: "spacious",
        paragraphSpacing: "spacious",
      }),
    ).toMatchObject({
      fontSize: 16,
      lineHeight: 32,
      codeLineHeight: 23,
      paragraphSpacing: 28,
      listItemSpacing: 10,
      headingMarginTop: 12,
      headingMarginBottom: 14,
      blockMarginBottom: 28,
    });

    expect(
      resolveNativeMarkdownTypography(20, {
        lineSpacing: "spacious",
        paragraphSpacing: "relaxed",
      }),
    ).toMatchObject({
      fontSize: 20,
      lineHeight: 40,
      codeLineHeight: 29,
      paragraphSpacing: 23,
      listItemSpacing: 8,
      headingMarginTop: 13,
      headingMarginBottom: 13,
      blockMarginBottom: 23,
    });
  });
});
