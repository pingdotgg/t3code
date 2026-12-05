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

  it("moves the cut back so Indic conjuncts stay whole", () => {
    expect(truncate("नमस्ते", 4)).toBe("नम...");
    expect(truncate("Go क्ष्मा notes", 7)).toBe("Go...");
    expect(truncate("Go ক্ষমা notes", 5)).toBe("Go...");
    expect(truncate("Go क्षमा notes", 6)).toBe("Go क्ष...");
    expect(truncate("Go क्\u200dष notes", 5)).toBe("Go...");
    expect(truncate("Go क्\u200dष notes", 6)).toBe("Go...");
    expect(truncate("Go क्\u200cष notes", 6)).toBe("Go क्\u200c...");
  });

  it("keeps Unicode 17 conjuncts whole at the title cutoff", () => {
    const prefix = "a".repeat(47);
    for (const conjunct of ["ក្ក", "က္က", "ᩈ᩠ᩈ", "ᬓ᭄ᬓ", "ꦏ꧀ꦏ", "𑼒𑽂𑼒"]) {
      expect(truncate(`${prefix} ${conjunct} additional text`), conjunct).toBe(`${prefix}...`);
      expect(truncate(`${prefix.slice(1)} ${conjunct} additional text`)).toBe(
        `${prefix.slice(1)} ${conjunct}...`,
      );
    }
  });

  it("keeps conjoining Hangul syllables whole at the title cutoff", () => {
    expect(truncate(`${"a".repeat(48)} ᄒᆞᆫ글 follows`)).toBe(`${"a".repeat(48)}...`);
  });

  it("keeps Thai and Lao AM vowels with their consonant", () => {
    expect(truncate("Go \u0e01\u0e33 notes", 4)).toBe("Go...");
    expect(truncate("Go \u0e81\u0eb3 notes", 4)).toBe("Go...");
    expect(truncate("Go \u0e01\u0e33 notes", 5)).toBe("Go \u0e01\u0e33...");
  });

  it.each([
    ["before a joiner", "👩‍💻", 1],
    ["after a joiner", "👩‍💻", 2],
    ["inside a multi-part emoji", "👩🏽‍❤️‍👩🏻", 5],
    ["before a skin tone", "👍🏽", 1],
    ["inside a tag flag", "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", 3],
  ] as const)("moves the cut back %s", (_boundary, emoji, offset) => {
    expect(truncate(`Title ${emoji} notes`, 6 + offset)).toBe("Title...");
  });

  it("moves the cut back so prepend signs stay with their following character", () => {
    expect(truncate(`${"a".repeat(49)}\u0600\u0661 notes`, 50)).toBe(`${"a".repeat(49)}...`);
    expect(truncate(`${"a".repeat(48)}\u0600 notes`, 50)).toBe(`${"a".repeat(48)}...`);
    expect(truncate(`${"a".repeat(48)}\u0600\u0601\u0661 notes`, 50)).toBe(`${"a".repeat(48)}...`);
    expect(truncate(`${"a".repeat(49)}\u0600\nnotes`, 50)).toBe(`${"a".repeat(49)}\u0600...`);
  });
});
