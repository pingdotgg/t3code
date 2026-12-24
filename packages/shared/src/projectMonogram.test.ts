import { describe, expect, it } from "vite-plus/test";

import { countProjectMonogramGraphemes, projectMonogram } from "./projectMonogram.ts";

describe("projectMonogram", () => {
  it("uses two letters for Latin names", () => {
    expect(projectMonogram("Paseo")).toBe("PO");
    expect(projectMonogram("OpenLess")).toBe("OS");
    expect(projectMonogram("Auto Monogram")).toBe("AM");
    expect(projectMonogram("web2 app")).toBe("W2");
    expect(projectMonogram("Café Ünïcode")).toBe("CÜ");
  });

  it("keeps Thai and Lao sara am whole", () => {
    expect(projectMonogram("สำนักงาน")).toBe("สน");
    expect(projectMonogram("ສຳນັກງານ")).toBe("ສນ");
    expect(projectMonogram("น้ำใส ทำ")).toBe("น้ท");
  });

  it("uses one character for CJK names", () => {
    expect(projectMonogram("健康顾问")).toBe("健");
    expect(projectMonogram("定时任务与编排")).toBe("定");
    expect(projectMonogram("ひらがな")).toBe("ひ");
    expect(projectMonogram("カタカナ")).toBe("カ");
    expect(projectMonogram("건강 상담")).toBe("건");
    expect(projectMonogram("〆切管理")).toBe("〆");
    expect(projectMonogram("ー長")).toBe("ー");
    expect(projectMonogram("か\u309Aな")).toBe("か\u309A");
  });

  it("keeps a Chakma conjunct whole instead of joining its virama to another letter", () => {
    expect(projectMonogram("\u{11107}\u{11133}\u{11125}\u{11122}")).toBe(
      "\u{11107}\u{11133}\u{11125}\u{11122}",
    );
    expect(projectMonogram("a\u{11133}\u{11108}")).toBe("A\u{11133}\u{11108}");
  });

  it("keeps a Newa conjunct whole instead of joining its virama to another letter", () => {
    expect(projectMonogram("\u{1140E}\u{11442}\u{11433}\u{1140F}")).toBe(
      "\u{1140E}\u{11442}\u{11433}\u{1140F}",
    );
    expect(projectMonogram("a\u{11442}\u{1140F}")).toBe("A\u{11442}\u{1140F}");
  });

  it("keeps Brahmi, Grantha, Siddham and Kawi conjunct initials whole", () => {
    expect(projectMonogram("\u{11013}\u{11046}\u{11031}\u{11013} \u{11014}")).toBe(
      "\u{11013}\u{11046}\u{11031}\u{11014}",
    );
    expect(projectMonogram("\u{11315}\u{1134D}\u{11337}")).toBe("\u{11315}\u{1134D}\u{11337}");
    expect(projectMonogram("\u{1158E}\u{115BF}\u{115AC}")).toBe("\u{1158E}\u{115BF}\u{115AC}");
    expect(projectMonogram("\u{11F12}\u{11F42}\u{11F30}")).toBe("\u{11F12}\u{11F42}\u{11F30}");
  });

  it("keeps a conjunct whole when ZWJ comes before the virama", () => {
    expect(projectMonogram("\u09B0\u200D\u09CD\u09AF\u09BE\u09AE")).toBe(
      "\u09B0\u200D\u09CD\u09AF\u09BE\u09AE",
    );
    expect(
      projectMonogram("\u09B0\u200D\u09CD\u09AF\u09BE\u09AE \u099F\u09C7\u09B8\u09CD\u099F"),
    ).toBe("\u09B0\u200D\u09CD\u09AF\u09BE\u099F\u09C7");
    expect(projectMonogram("\u0D9A\u200D\u0DCA\u0DC2")).toBe("\u0D9A\u200D\u0DCA\u0DC2");
  });

  it("shows a lone Tibetan stack once", () => {
    expect(projectMonogram("སྒྲ")).toBe("སྒྲ");
    expect(projectMonogram("སྐ")).toBe("སྐ");
  });
});

describe("countProjectMonogramGraphemes", () => {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

  it("counts each conjunct as one grapheme where ICU splits it", () => {
    expect(countProjectMonogramGraphemes("क्षेत्र")).toBe(2);
    expect(countProjectMonogramGraphemes("\u1100\u1100A")).toBe(2);
    expect(countProjectMonogramGraphemes("\u0C95\u0CCD\u0CB7\u0C95\u0CCD\u0CB7", segmenter)).toBe(
      2,
    );
    expect(countProjectMonogramGraphemes("\u0A15\u0A4D\u0A38\u0A15\u0A4D\u0A38", segmenter)).toBe(
      2,
    );
    expect(
      countProjectMonogramGraphemes("\u0D9A\u0DCA\u200D\u0DC2\u0D9A\u0DCA\u200D\u0DC2", segmenter),
    ).toBe(2);
    expect(countProjectMonogramGraphemes("\u0D9A\u200D\u0DCA\u0DC2", segmenter)).toBe(1);
    expect(countProjectMonogramGraphemes("\u0CB8\u0CCD\u0CA4\u0CCD\u0CB0\u0CC0", segmenter)).toBe(
      1,
    );
    expect(countProjectMonogramGraphemes("\u{11315}\u{1134D}\u{11337}", segmenter)).toBe(1);
  });

  it("counts Burmese vowel and tone signs with their letter", () => {
    expect(countProjectMonogramGraphemes("ကားခါ", segmenter)).toBe(2);
  });

  it("counts Thai and Lao sara am after NFKC with its letter", () => {
    expect(countProjectMonogramGraphemes("ทำง".normalize("NFKC"), segmenter)).toBe(2);
    expect(countProjectMonogramGraphemes("ຄຳນ".normalize("NFKC"), segmenter)).toBe(2);
  });

  it("still counts separate letters", () => {
    expect(countProjectMonogramGraphemes("\u0D05\u0D28\u0D4D\u200D")).toBe(2);
    expect(countProjectMonogramGraphemes("क्\u200Cष")).toBe(2);
    expect(countProjectMonogramGraphemes("\u0C95\u0C95\u0C95", segmenter)).toBe(3);
    expect(countProjectMonogramGraphemes("ABC", segmenter)).toBe(3);
  });
});
