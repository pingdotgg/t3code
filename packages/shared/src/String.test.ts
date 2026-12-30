import { describe, expect, it } from "vite-plus/test";

import { sliceCodeUnits, trimToCodeUnits, truncate } from "./String.ts";

describe("truncate", () => {
  it("cuts by Unicode code point so emoji stay whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
  });

  it("drops whitespace at the cut before the ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello...");
  });
});

describe("sliceCodeUnits and trimToCodeUnits", () => {
  it("never splits surrogate pairs, flags, ZWJ sequences, or combining marks", () => {
    const emoji = sliceCodeUnits(`${"a".repeat(63)}😀`, 64);
    expect(emoji).toBe("a".repeat(63));
    expect(emoji.isWellFormed()).toBe(true);

    expect(sliceCodeUnits(`${"a".repeat(62)}😀`, 64)).toBe(`${"a".repeat(62)}😀`);
    expect(sliceCodeUnits(`${"a".repeat(62)}🇺🇸`, 64)).toBe("a".repeat(62));
    expect(sliceCodeUnits(`${"a".repeat(60)}👨‍👩‍👧‍👦`, 64)).toBe("a".repeat(60));
    expect(sliceCodeUnits(`${"a".repeat(63)}e\u0301`, 64)).toBe("a".repeat(63));
    expect(sliceCodeUnits("hello ", 6)).toBe("hello ");
  });

  it("trims edges and trailing whitespace left before a dropped emoji", () => {
    expect(trimToCodeUnits(`  ${"a".repeat(62)} 😀  `, 64)).toBe("a".repeat(62));
    expect(trimToCodeUnits(`  ${"a".repeat(62)}😀  `, 64)).toBe(`${"a".repeat(62)}😀`);
    expect(trimToCodeUnits("abc", 0)).toBe("");
  });
});
