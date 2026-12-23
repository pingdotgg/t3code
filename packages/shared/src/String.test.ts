import { describe, expect, it } from "vite-plus/test";

import { graphemeCutIndex, truncate } from "./String.ts";

describe("truncate", () => {
  it("cuts by Unicode code point so emoji stay whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
  });

  it("drops whitespace at the cut before the ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello...");
  });

  it("keeps Sinhala ZWJ conjuncts and NFKC Thai/Lao am vowels whole", () => {
    expect(truncate("abc ශ්‍රී", 7)).toBe("abc...");
    expect(truncate("abc \u0D9A\u200D\u0DCA\u0DBB", 7)).toBe("abc...");
    expect(truncate("abc \u0DC1\u0DCA\u0DBB", 6)).toBe("abc \u0DC1\u0DCA...");
    expect(truncate("abc \u0E17\u0E4D\u0E32", 6)).toBe("abc...");
    expect(truncate("abc \u0E97\u0ECD\u0EB2", 6)).toBe("abc...");
    expect(truncate("abc \u0E17\u0E32", 5)).toBe("abc \u0E17...");
  });
});

describe("graphemeCutIndex", () => {
  it("walks back past chained Sinhala ZWJ conjuncts", () => {
    const chars = Array.from("abc \u0D9A\u0DCA\u200D\u0DC2\u0DCA\u200D\u0DBB");
    expect(graphemeCutIndex(chars, 10)).toBe(4);
  });
});
