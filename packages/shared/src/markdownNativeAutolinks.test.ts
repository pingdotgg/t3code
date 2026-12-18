import { describe, expect, it } from "vite-plus/test";
import { markdownWithNativeAutolinks } from "./markdownNativeAutolinks.ts";

describe("markdownWithNativeAutolinks", () => {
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
  ])("wraps a bare URL md4c drops or cuts short: %s", (url) => {
    expect(markdownWithNativeAutolinks(`See ${url} now`)).toBe(`See <${url}> now`);
  });

  it.each([
    ["**https://example.xyz/it's**.", "**<https://example.xyz/it's>**."],
    ["(https://example.xyz/a?b=c?d).", "(<https://example.xyz/a?b=c?d>)."],
    ["Math $x$\n\nSee https://example.xyz/it's", "Math $x$\n\nSee <https://example.xyz/it's>"],
  ])("ends the URL where web does: %j", (markdown, expected) => {
    expect(markdownWithNativeAutolinks(markdown)).toBe(expected);
  });

  it.each([
    "See https://github.com/pingdotgg/t3code/pull/12#issuecomment-3, https://localhost:3000/x/.",
    "`https://example.xyz/it's` and\n\n```\nhttps://example.xyz/it's\n```",
    "[see https://example.xyz/it's](https://example.xyz/it's)",
    "<https://example.xyz/it's> and src=\"https://example.xyz/it's\"",
    "Math $x$ next to https://example.xyz/it's",
    "[https://example.xyz/docs][ref]\n\n[ref]: https://example.xyz/target",
    "[see https://example.xyz/it's][ref]\n\n[ref]: https://example.xyz/target",
    "[https://example.xyz/docs] and [https://example.xyz/it's]",
    "See {https://example.xyz/docs} now",
  ])("leaves URLs md4c links whole and URLs outside prose alone: %j", (markdown) => {
    expect(markdownWithNativeAutolinks(markdown)).toBe(markdown);
  });
});
