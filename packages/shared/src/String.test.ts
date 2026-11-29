import { describe, expect, it } from "vite-plus/test";

import { truncate } from "./String.ts";

describe("truncate", () => {
  it("cuts by Unicode code point so emoji stay whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
  });

  it("trims before measuring", () => {
    expect(truncate("  hello  ", 5)).toBe("hello");
  });

  it("drops whitespace at the cut before the ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello...");
  });

  it("moves the cut back so combining marks stay with their base", () => {
    expect(truncate("cafe\u0301!", 4)).toBe("caf...");
    expect(truncate("नमस्ते", 3)).toBe("नम...");
    expect(truncate("บ้านที่", 6)).toBe("บ้าน...");
    expect(truncate("\u26A0\uFE0F\u26A0\uFE0F", 3)).toBe("\u26A0\uFE0F...");
  });

  it("moves the cut back so flag emoji stay whole", () => {
    expect(truncate("Trip 🇯🇵🇰🇷 plans", 6)).toBe("Trip...");
    expect(truncate("Trip 🇯🇵🇰🇷 plans", 7)).toBe("Trip 🇯🇵...");
  });

  it.each([
    ["before a joiner", "👩‍💻", 1],
    ["after a joiner", "👩‍💻", 2],
    ["inside a multi-part emoji", "👩🏽‍❤️‍👩🏻", 5],
    ["before a skin tone", "👍🏽", 1],
    ["inside a tag flag", "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", 3],
    ["before a non-mark extender in a joined emoji", "👩\uFF9E‍💻", 1],
  ] as const)("moves the cut back %s", (_boundary, emoji, offset) => {
    expect(truncate(`Title ${emoji} notes`, 6 + offset)).toBe("Title...");
  });

  it("keeps the cluster before a joiner preceded by a spacing mark", () => {
    expect(truncate("Title 👩\u093E\u200D💻 notes", 9)).toBe("Title 👩\u093E\u200D...");
  });
});
