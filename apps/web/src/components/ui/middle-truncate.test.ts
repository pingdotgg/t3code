import { describe, expect, it } from "vite-plus/test";

import { splitForMiddleTruncate } from "./middle-truncate";

describe("splitForMiddleTruncate", () => {
  it("keeps a short last path segment whole", () => {
    expect(splitForMiddleTruncate("feature/ui-polish")).toEqual({
      head: "feature/",
      tail: "ui-polish",
    });
  });

  it("never cuts inside a grapheme cluster", () => {
    expect(splitForMiddleTruncate("readme-file-👨‍👩‍👧", 2)).toEqual({
      head: "readme-file-",
      tail: "👨‍👩‍👧",
    });
    expect(splitForMiddleTruncate("thumbs-up-👍🏽", 1)).toEqual({
      head: "thumbs-up-",
      tail: "👍🏽",
    });
    expect(splitForMiddleTruncate("👨‍👩‍👧‍👦", 2)).toBeNull();
  });

  it("never starts the tail on a Myanmar vowel sign split off its letter", () => {
    // Intl.Segmenter gives ာ (U+102C) its own cluster, so the cut must move before ရော.
    expect(splitForMiddleTruncate("ဈေးဆိုင် အရောင်းစာရင်း")).toEqual({
      head: "ဈေးဆိုင် အ",
      tail: "ရောင်းစာရင်း",
    });
  });

  it("never starts the tail inside a Sinhala conjunct or a two-character Thai sara am", () => {
    expect(splitForMiddleTruncate("readme-file-\u0DC1\u0DCA\u200D\u0DBB\u0DD3", 2)).toEqual({
      head: "readme-file-",
      tail: "\u0DC1\u0DCA\u200D\u0DBB\u0DD3",
    });
    expect(splitForMiddleTruncate("readme-file-\u0E17\u0E4D\u0E32", 1)).toEqual({
      head: "readme-file-",
      tail: "\u0E17\u0E4D\u0E32",
    });
  });
});
