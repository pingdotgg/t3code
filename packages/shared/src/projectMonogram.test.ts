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

  it("keeps conjuncts intact in other Brahmic scripts", () => {
    expect(projectMonogram("ক্ষমা")).toBe("ক্ষমা");
    expect(projectMonogram("ਪ੍ਰੀਤ")).toBe("ਪ੍ਰੀਤ");
    expect(projectMonogram("ક્ષમા")).toBe("ક્ષમા");
    expect(projectMonogram("କ୍ଷମା")).toBe("କ୍ଷମା");
    expect(projectMonogram("క్షమ")).toBe("క్షమ");
    expect(projectMonogram("ಕ್ಷಮೆ")).toBe("ಕ್ಷಮೆ");
    expect(projectMonogram("ক্\u200Dষমা দল")).toBe("ক্\u200Dষদ");
    expect(projectMonogram("क्\u200Dবাংলা দল")).toBe("क्দ");
    expect(projectMonogram("ශ්\u200Dරී")).toBe("ශ්\u200Dරී");
    expect(projectMonogram("ශ්\u200Dරී ලංකා")).toBe("ශ්\u200Dරීලං");
    expect(projectMonogram("ප්\u200Dරොජෙක්ට්")).toBe("ප්\u200Dරොට්");
    expect(projectMonogram("ක්\u200DAPI2")).toBe("ක්A");
    expect(projectMonogram("ക്ഷേമം")).toBe("ക്ഷേമം");
    expect(projectMonogram("പ്രോജക്റ്റ്")).toBe("പ്രോക്റ്റ്");
    expect(projectMonogram("ഓര്\u200Dമ")).toBe("ഓമ");
    expect(projectMonogram("ര്\u200D Kerala")).toBe("ർK");
    expect(projectMonogram("അവന്\u200D")).toBe("അൻ");
    expect(projectMonogram("\u1000\u1039\u1000 Alpha")).toBe("\u1000\u1039\u1000A");
    expect(projectMonogram("\u1B13\u1B44\u1B31 Alpha")).toBe("\u1B13\u1B44\u1B31A");
    expect(projectMonogram("\u1000\u1039\u1000")).toBe("\u1000\u1039\u1000");
    expect(projectMonogram("\u1B05\u1B44")).toBe("\u1B05\u1B44\u1B05\u1B44");
    expect(projectMonogram("\uA98F\uA9C0\uA9B1 Alpha")).toBe("\uA98F\uA9C0\uA9B1A");
    expect(projectMonogram("\uA98F\uA9C0\uA9B1")).toBe("\uA98F\uA9C0\uA9B1");
    expect(projectMonogram("\u1A20\u1A60\u1A20 Alpha")).toBe("\u1A20\u1A60\u1A20A");
    expect(projectMonogram("\u1A20\u1A60\u1A20")).toBe("\u1A20\u1A60\u1A20");
    expect(projectMonogram("\u1A20\u1A65\u1A75\u1A60\u200D\u1A36 Alpha")).toBe(
      "\u1A20\u1A65\u1A60\u1A75\u200D\u1A36A",
    );
    expect(projectMonogram("श्री")).toBe("श्री");
    expect(projectMonogram("ശ്രീ")).toBe("ശ്രീ");
    expect(projectMonogram("क्")).toBe("क्क्");
    expect(projectMonogram("a्क")).toBe("A्कA्क");
  });

  it("keeps Khmer subscript consonants in the first cluster", () => {
    expect(projectMonogram("ខ្មែរ")).toBe("ខ្មែរ");
    expect(projectMonogram("ថ្មី")).toBe("ថ្មី");
    expect(projectMonogram("ថ្មី ខ្មែរ")).toBe("ថ្មីខ្មែ");
  });

  it("normalizes width and keeps supplementary ideographs whole", () => {
    expect(projectMonogram("ｶﾞﾅ")).toBe("ガ");
    expect(projectMonogram("𠮷野家")).toBe("𠮷");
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
