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

  it.each([
    "Control: see https://github.com/pingdotgg/t3code here",
    "参考：<https://example.com>",
    "See {https://example.xyz/docs} now",
    "[https://example.xyz/docs][ref]\n\n[ref]: https://example.xyz/target",
  ])("are left alone when md4c already decides them: %s", (markdown) => {
    expect(render(markdown)).toBe(markdown);
  });
});

describe("bare URLs md4c's permissive autolink scan rejects or cuts short", () => {
  it.each([
    "https://münchen.example.de/x",
    "https://ci.labs.example.xyz/repos/Müller-Lüdenscheid",
    "https://de.wikipedia.org/wiki/Straße",
    "https://example.xyz/emoji/😀",
    "https://example.xyz/login?next=/repos/3",
    "https://example.xyz/item;jsessionid=AB12",
    "https://example.xyz/a=b",
    "https://example.xyz/price/$5",
    "https://user@example.xyz/x",
    "https://example.xyz/a?b=c?d",
    "https://example.xyz/it's",
    "https://example.xyz/glob/*.ts",
  ])("are handed to the native renderer as explicit links: %s", (url) => {
    expect(render(`See ${url} now`)).toBe(`See <${url}> now`);
  });
});

describe("ruby annotations", () => {
  it("keep readings apart from their base text when the markup has no rp", () => {
    expect(render("お<ruby>茶<rt>ちゃ</rt></ruby>を<ruby>飲<rt>の</rt></ruby>みます")).toBe(
      "お茶 (ちゃ) を飲 (の) みます",
    );
  });
});

describe("ruby annotations inside emphasis", () => {
  it.each([
    ["**<ruby>茶<rt>ちゃ</rt></ruby>**を", "**茶 (ちゃ)​**を"],
    ["~~<ruby>茶<rt>ちゃ</rt></ruby>~~", "~~茶 (ちゃ)​~~"],
  ])("keep the closing delimiter able to close: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });
});
