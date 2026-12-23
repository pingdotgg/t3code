import { describe, expect, it } from "vite-plus/test";

import { graphemePrefix, graphemePrefixByCodePoints } from "./graphemes.ts";

describe("graphemePrefix", () => {
  it("keeps a Sinhala virama + ZWJ conjunct whole", () => {
    const text = "abc ශ්‍රී";
    expect(graphemePrefix(text, 7)).toBe("abc ");
    expect(graphemePrefix(text, 8)).toBe("abc ");
    expect(graphemePrefix(text, 6)).toBe("abc ");
    expect(graphemePrefixByCodePoints(text, 7)).toBe("abc ");
  });

  it("keeps a Sinhala ZWJ + virama conjunct and chained conjuncts whole", () => {
    expect(graphemePrefix("abc \u0D9A\u200D\u0DCA\u0DBB", 7)).toBe("abc ");
    expect(graphemePrefix("abc \u0D9A\u0DCA\u200D\u0DC2\u0DCA\u200D\u0DBB", 10)).toBe("abc ");
  });

  it("does not join a Sinhala halant without ZWJ", () => {
    expect(graphemePrefix("abc \u0DC1\u0DCA\u0DBB", 6)).toBe("abc \u0DC1\u0DCA");
  });

  it("falls back to a code-point cut when the first Sinhala conjunct exceeds limit", () => {
    expect(graphemePrefix("ශ්‍රී", 3)).toBe("\u0DC1\u0DCA\u200D");
  });

  it("keeps NFKC-decomposed Thai sara am and Lao am whole", () => {
    expect(graphemePrefix("abc \u0E17\u0E4D\u0E32", 6)).toBe("abc ");
    expect(graphemePrefix("abc \u0E17\u0E48\u0E4D\u0E32", 7)).toBe("abc ");
    expect(graphemePrefix("abc \u0E97\u0ECD\u0EB2", 6)).toBe("abc ");
    expect(graphemePrefix("abc \u0E17\u0E32", 5)).toBe("abc \u0E17");
  });

  it("preserves Devanagari conjuncts, flags, and Myanmar dependent vowel signs", () => {
    expect(graphemePrefix("abc क्षा", 6)).toBe("abc ");
    expect(graphemePrefix("abc 🇸🇪", 6)).toBe("abc ");
    expect(graphemePrefix("abc \u1000\u102B", 5)).toBe("abc ");
  });
});
