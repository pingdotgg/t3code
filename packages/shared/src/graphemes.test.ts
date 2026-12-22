import { describe, expect, it } from "vite-plus/test";

import { graphemePrefix } from "./graphemes.ts";

describe("graphemePrefix", () => {
  it.each([
    ["Sinhala conjunct", "abc \u0DC1\u0DCA\u200D\u0DBB\u0DD3", 7],
    ["Thai sara am spelled as NFKC does", "abc \u0E17\u0E4D\u0E32", 6],
  ])("ends the cut before a letter that does not fit: %s", (_name, text, limit) => {
    expect(graphemePrefix(text, limit)).toBe("abc ");
  });
});
