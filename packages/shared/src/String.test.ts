import { describe, expect, it } from "vite-plus/test";

import { truncate } from "./String.ts";

describe("truncate", () => {
  it("cuts by Unicode code point so emoji stay whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
  });

  it("drops whitespace at the cut before the ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello...");
  });

  it.each([
    ["Sinhala conjunct", "abc \u0DC1\u0DCA\u200D\u0DBB\u0DD3", 7],
    ["Sinhala conjunct of three consonants", "abc \u0DB1\u0DCA\u200D\u0DAF\u0DCA\u200D\u0DBB", 10],
    ["Thai sara am spelled as NFKC does", "abc \u0E17\u0E4D\u0E32", 6],
    ["Lao sara am spelled as NFKC does", "abc \u0E97\u0ECD\u0EB2", 6],
  ])("ends the cut before a letter that does not fit: %s", (_name, text, maxLength) => {
    expect(truncate(text, maxLength)).toBe("abc...");
  });
});
