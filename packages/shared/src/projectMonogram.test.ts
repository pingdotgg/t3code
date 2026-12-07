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
});
