import { describe, expect, it } from "vite-plus/test";

import { graphemePrefix } from "./graphemes.ts";

describe("graphemePrefix", () => {
  it.each([
    ["Sinhala conjunct", "abc \u0DC1\u0DCA\u200D\u0DBB\u0DD3", 7],
    ["Thai sara am spelled as NFKC does", "abc \u0E17\u0E4D\u0E32", 6],
    ["Lao sara am spelled as NFKC does", "abc \u0E97\u0ECD\u0EB2", 6],
    ["Sinhala touching letters", "abc \u0D9A\u200D\u0DCA\u0DC2", 7],
    ["Sinhala conjunct of three consonants", "abc \u0DB1\u0DCA\u200D\u0DAF\u0DCA\u200D\u0DBB", 10],
  ])("ends the cut before a letter that does not fit: %s", (_name, text, limit) => {
    expect(graphemePrefix(text, limit)).toBe("abc ");
  });

  it("still cuts between Sinhala and Thai letters that are not joined", () => {
    expect(graphemePrefix("\u0DC1\u0DCA\u0DBB\u0DD3", 2)).toBe("\u0DC1\u0DCA");
    expect(graphemePrefix("\u0E17\u0E32\u0E19", 1)).toBe("\u0E17");
  });
});
