import { describe, expect, it } from "vite-plus/test";

import { projectMonogram } from "./projectMonogram.ts";

describe("projectMonogram", () => {
  it("uses two letters for Latin names", () => {
    expect(projectMonogram("Paseo")).toBe("PO");
    expect(projectMonogram("OpenLess")).toBe("OS");
    expect(projectMonogram("Auto Monogram")).toBe("AM");
    expect(projectMonogram("web2 app")).toBe("W2");
    expect(projectMonogram("Café Ünïcode")).toBe("CÜ");
  });

  it("keeps the second initial when the first uppercases to several letters", () => {
    expect(projectMonogram("ß2")).toBe("S2");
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

  it("keeps combining marks attached to their letter", () => {
    expect(projectMonogram("v\u0301elo")).toBe("V\u0301O");
    expect(projectMonogram("สวัสดี")).toBe("สดี");
    expect(projectMonogram("ǰava")).toBe("J\u030CA");
    expect(projectMonogram("क्षेत्र योजना")).toBe("क्षेयो");
    expect(projectMonogram("क्\u200Dषेत्र योजना")).toBe("क्\u200Dषेयो");
    expect(projectMonogram("वाक्X")).toBe("वाX");
    expect(projectMonogram("वाक्\u200DAPI2")).toBe("वाA");
  });

  it("normalizes width and keeps supplementary ideographs whole", () => {
    expect(projectMonogram("ｶﾞﾅ")).toBe("ガ");
    expect(projectMonogram("𠮷野家")).toBe("𠮷");
  });

  it.each([
    ["ক্\u200Dষেত্র পরিকল্পনা", "ক্\u200Dষেপ"],
    ["নতুন ক্ষেত্র", "নক্ষে"],
    ["ক্ষেত্র", "ক্ষেত্র"],
    ["ক্ষেত্র2 পরিকল্পনা", "ক্ষে2"],
    ["র\u200D্যাশ পরিকল্পনা", "র\u200D্যাপ"],
    ["ક્ષેત્ર યોજના", "ક્ષેયો"],
    ["ସ୍ଥାନ ଯୋଜନା", "ସ୍ଥାଯୋ"],
    ["క్షేత్రం ప్రణాళిక", "క్షేప్ర"],
    ["ക്ഷേത്രം പദ്ധതി", "ക്ഷേപ"],
    ["ಕ್ಷೇತ್ರ ಯೋಜನೆ", "ಕ್ಷೇಯೋ"],
    ["ಕ್ಷೇತ್ರ", "ಕ್ಷೇತ್ರ"],
    ["ක්\u200Dරියාව ව්\u200Dයාපෘතිය", "ක්\u200Dරිව්\u200Dයා"],
    ["க்ஷேத்திரம் திட்டம்", "க்ஷேதி"],
    ["ਪ੍ਰੋਜੈਕਟ ਯੋਜਨਾ", "ਪ੍ਰੋਯੋ"],
    ["ਪੰਜਾਬੀ ਪ੍ਰੋਜੈਕਟ", "ਪੰਪ੍ਰੋ"],
  ])("keeps conjuncts intact in %s", (name, expected) => {
    expect(projectMonogram(name)).toBe(expected);
  });

  it("keeps ordinary Tamil consonants separate after a pulli", () => {
    expect(projectMonogram("அன்பு")).toBe("அபு");
  });

  it.each([
    ["တာ အစီအစဉ်", "တာအ"],
    ["မြန်မာ", "မြမာ"],
    ["စီမံကိန်း", "စီန်း"],
    ["စီမံကိန်း မာ", "စီမာ"],
  ])("keeps standalone vowel and tone marks attached in %s", (name, expected) => {
    expect(projectMonogram(name)).toBe(expected);
  });

  it("keys mixed names on their first letter or number", () => {
    expect(projectMonogram("健康App")).toBe("健");
    expect(projectMonogram("  健康 Paseo")).toBe("健");
    expect(projectMonogram("Paseo 健康")).toBe("P健");
    expect(projectMonogram("AI助手")).toBe("A手");
  });

  it("falls back when the name has no letters or digits", () => {
    expect(projectMonogram("")).toBe("PR");
    expect(projectMonogram("—")).toBe("PR");
  });
});
