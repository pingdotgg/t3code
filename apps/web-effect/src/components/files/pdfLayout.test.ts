import { describe, expect, it } from "vite-plus/test";
import { pdfFindIncludes, pdfFindMatchRuns } from "./pdfLayout.ts";

describe("pdfFindMatchRuns", () => {
  it("finds and highlights an accent stored apart from its letter, as apps/web (#57962)", () => {
    expect(pdfFindIncludes("Cafe\u0301 au lait", "caf\u00e9")).toBe(true);
    expect(pdfFindMatchRuns(["Cafe", "\u0301 au lait"], "caf\u00e9")).toEqual([true, true]);
    expect(pdfFindMatchRuns(["Cafe", "\u0301"], "cafe")).toEqual([false, false]);
    // NFC swaps the shadda and the fatha; neither joins the letter the match ends on.
    expect(pdfFindMatchRuns(["مد\u0651", "\u064e النص"], "مد")).toEqual([true, false]);
    // Capital iota takes only the diaeresis; lowercase iota takes the acute too.
    expect(pdfFindIncludes("ΜΑΙ\u0308\u0301ΟΥ", "μα\u0390ου")).toBe(true);
    expect(pdfFindMatchRuns(["ΜΑΙ", "\u0308", "\u0301ΟΥ"], "μαι\u0308\u0301ου")).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("finds a typeset hyphen typed as a plain one, as apps/web (#57779)", () => {
    expect(pdfFindIncludes("COVID\u201019 cases rose", "covid-19 cases")).toBe(true);
    expect(pdfFindMatchRuns(["the post\u2010", "war years"], "post-war")).toEqual([true, true]);
    expect(pdfFindIncludes("Wi\u2011Fi only", "wi-fi")).toBe(true);
  });

  it("finds words split by soft hyphens or a combining mark before a line-end hyphen, as apps/web (#66981)", () => {
    expect(pdfFindIncludes("hyphen\u00adation rules", "hyphenation")).toBe(true);
    expect(pdfFindMatchRuns(["hyphen\u00ad", "ation rules"], "hyphenation")).toEqual([true, true]);
    expect(pdfFindIncludes("hyphenation", "hyphen\u00adation")).toBe(true);
    expect(pdfFindIncludes("Cafe\u0301-\nteria", "caf\u00e9teria")).toBe(true);
    expect(pdfFindMatchRuns(["Cafe\u0301-", "\n", "teria"], "caf\u00e9teria")).toEqual([
      true,
      false,
      true,
    ]);
  });

  it("finds Wi-Fi across a line break, as apps/web (#63965)", () => {
    expect(pdfFindIncludes("Wi-\nFi", "wi-fi")).toBe(true);
    expect(pdfFindMatchRuns(["Wi-", "\n", "Fi"], "Wi-Fi")).toEqual([true, false, true]);
    expect(pdfFindIncludes("quar-\nterly", "quarterly")).toBe(true);
  });

  it("finds a Turkish dotted capital I typed as a plain i and highlights its separate dot runs, as apps/web (#61963)", () => {
    expect(pdfFindIncludes("İSTANBUL Şubesi", "istanbul")).toBe(true);
    expect(pdfFindMatchRuns(["Merkez: ", "İzmir"], "izmir")).toEqual([false, true]);
    expect(pdfFindIncludes("İzmir", "İZMİR")).toBe(true);
    expect(pdfFindMatchRuns(["I", "\u0307STANBUL"], "İSTANBUL")).toEqual([true, true]);
    expect(pdfFindMatchRuns(["I", "\u0307", "STANBUL"], "İSTANBUL")).toEqual([true, true, true]);
    expect(pdfFindMatchRuns(["I", "\u0307", "\u0307"], "i")).toEqual([true, true, false]);
    expect(pdfFindMatchRuns(["İ", "\u0307"], "i")).toEqual([true, false]);
    expect(pdfFindMatchRuns(["I", "\u0307", "\u0301", "x"], "íx")).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it("joins Chinese and Japanese words wrapped across lines without a space, as apps/web (#56475, #56566)", () => {
    expect(pdfFindIncludes("季度\n报告", "季度报告")).toBe(true);
    expect(pdfFindIncludes("四半期\nレポート", "四半期レポート")).toBe(true);
    expect(pdfFindIncludes("人々\nの暮らし", "人々の暮らし")).toBe(true);
    expect(pdfFindIncludes("季度 报告", "季度报告")).toBe(false);
    expect(pdfFindMatchRuns(["前文", "季度", "\n", "报告"], "季度报告")).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });
});
