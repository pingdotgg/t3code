import { describe, expect, it } from "vite-plus/test";
import {
  currentPdfPage,
  pdfFindIncludes,
  pdfFindMatchRuns,
  pdfPageOffsets,
  pdfPageScrollTop,
  visiblePdfPages,
} from "./pdfLayout";

describe("mixed-height page layout", () => {
  // A short banner page, a letter page, then a page half as tall as it is wide.
  const ratios = [140 / 612, 792 / 612, 306 / 612];
  const width = 612;
  const offsets = pdfPageOffsets(ratios, width);

  it("stacks pages with a gap before, between, and after them", () => {
    expect(offsets).toEqual([16, 172, 980, 1302]);
  });

  it("jumps to each page so that page becomes current", () => {
    for (const index of [0, 1, 2])
      expect(currentPdfPage(offsets, 3, pdfPageScrollTop(offsets, index))).toBe(index);
    expect(pdfPageScrollTop(offsets, 7)).toBe(0);
    // Measured pages can come in shorter than estimated, leaving the scroll offset past the end.
    expect(currentPdfPage(offsets, 3, offsets[3]!)).toBe(2);
  });

  it("mounts pages within a viewport above and two below", () => {
    const indexes = (scrollTop: number, height: number) =>
      visiblePdfPages(ratios, offsets, scrollTop, height).map((page) => page.index);
    expect(indexes(0, 100)).toEqual([0, 1]);
    expect(indexes(1100, 100)).toEqual([2]);
    expect(indexes(1100, 900)).toEqual([1, 2]);
    // Page 2 starts 180px (1.8 viewports) below the visible bottom of 800.
    expect(indexes(700, 100)).toEqual([1, 2]);
    expect(visiblePdfPages(ratios, offsets, 0, 100)[0]).toEqual({ index: 0, ratio: ratios[0] });
  });
});

describe("pdfFindMatchRuns", () => {
  it("highlights every run a match spans when a word is split across spans", () => {
    expect(pdfFindMatchRuns(["Quarter", "ly outlook", " for Q3"], "quarterly OUTLOOK")).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("finds the same pages the highlights do", () => {
    const page = "Q3 quarterly\noutlook ahead, the quar-\nterly report";
    expect(pdfFindIncludes(page, "Quarterly  OUTLOOK")).toBe(true);
    expect(pdfFindIncludes(page, "quarterly report")).toBe(true);
    expect(pdfFindIncludes(page, "bud-get")).toBe(false);
    expect(pdfFindIncludes(page, " ")).toBe(false);
    expect(pdfFindIncludes("Q3 Quarterly\noutlook", "QUARTERLY")).toBe(true);

    expect(pdfFindIncludes("Milk: ½ cup", "1/2 cup")).toBe(true);
    expect(pdfFindIncludes("1/4 cup", "¼ cup")).toBe(true);
    expect(pdfFindMatchRuns(["¾", " cup", " flour"], "3/4 cup")).toEqual([true, true, false]);

    expect(pdfFindIncludes("ΟΣ", "οσ")).toBe(true);
    expect(pdfFindMatchRuns(["Ο", "Σ"], "ΟΣ")).toEqual([true, true]);
  });

  it("finds a typeset hyphen typed as a plain one, as pdf.js does", () => {
    expect(pdfFindIncludes("COVID\u201019 cases rose", "covid-19 cases")).toBe(true);
    expect(pdfFindMatchRuns(["the post\u2010", "war years"], "post-war")).toEqual([true, true]);
  });

  it("finds a Turkish dotted capital I typed as a plain i", () => {
    expect(pdfFindIncludes("İSTANBUL Şubesi", "istanbul")).toBe(true);
    expect(pdfFindMatchRuns(["Merkez: ", "İzmir"], "izmir")).toEqual([false, true]);
    expect(pdfFindIncludes("İzmir", "İZMİR")).toBe(true);
    expect(pdfFindMatchRuns(["I", "\u0307STANBUL"], "İSTANBUL")).toEqual([true, true]);
  });

  it("finds and highlights an accent stored apart from its letter", () => {
    expect(pdfFindIncludes("Cafe\u0301 au lait", "caf\u00e9")).toBe(true);
    expect(pdfFindMatchRuns(["Cafe", "\u0301 au lait"], "caf\u00e9")).toEqual([true, true]);
    expect(pdfFindMatchRuns(["r\u00e9sume", "\u0301"], "r\u00e9sum\u00e9")).toEqual([true, true]);
    expect(pdfFindMatchRuns(["Cafe", "\u0301"], "cafe")).toEqual([false, false]);
    // Two marks split across runs out of canonical order: e, circumflex, then dot below.
    expect(pdfFindIncludes("Vie\u0302\u0323t", "vi\u1ec7t")).toBe(true);
    expect(pdfFindMatchRuns(["Vie\u0302", "\u0323t"], "vi\u1ec7t")).toEqual([true, true]);
    // NFC composes only the dot below of e with dot below and acute, so the page check finds the dotted e.
    expect(pdfFindIncludes("\u1eb9\u0301", "\u1eb9")).toBe(true);
    expect(pdfFindMatchRuns(["\u1eb9\u0301"], "\u1eb9")).toEqual([true]);
    // Lithuanian i with ogonek keeps its dot above: only a bare i drops it.
    expect(pdfFindMatchRuns(["\u012f", "\u0307\u0301"], "\u012f\u0307\u0301")).toEqual([
      true,
      true,
    ]);
    // Page NFC composes i with the later ogonek before the dot above could fold away.
    expect(pdfFindIncludes("i\u0307\u0328\u0301", "i\u0307\u0328\u0301")).toBe(true);
    expect(pdfFindMatchRuns(["i\u0307", "\u0328\u0301"], "i\u0307\u0328\u0301")).toEqual([
      true,
      true,
    ]);
  });

  it("joins Chinese and Japanese words wrapped across lines without a space", () => {
    expect(pdfFindIncludes("季度\n报告", "季度报告")).toBe(true);
    expect(pdfFindIncludes("四半期\nレポート", "四半期レポート")).toBe(true);
    expect(pdfFindIncludes("季度 报告", "季度报告")).toBe(false);
    expect(pdfFindIncludes("人々\nの暮らし", "人々の暮らし")).toBe(true);
    expect(pdfFindMatchRuns(["前文", "季度", "\n", "报告"], "季度报告")).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });

  it("keeps a line-end hyphen beside a digit with the next line, as pdf.js does", () => {
    const page = "cases of COVID-\n19 rose in 2020-\n2021";
    expect(pdfFindIncludes(page, "COVID-19")).toBe(true);
    expect(pdfFindIncludes(page, "2020-2021")).toBe(true);
    expect(pdfFindIncludes(page, "COVID- 19")).toBe(false);
    expect(pdfFindMatchRuns(["see GPT-", "\n", "4 here"], "gpt-4")).toEqual([true, false, true]);
    // A Devanagari vowel sign is not a letter, so its line-end hyphen stays.
    expect(pdfFindMatchRuns(["हिंदी-", "\n", "भाषा"], "हिंदी-भाषा")).toEqual([true, false, true]);
    expect(pdfFindIncludes("a list -\nitem", "list - item")).toBe(true);
    expect(pdfFindIncludes("COVID-\n\n19", "COVID-19")).toBe(false);
    expect(pdfFindMatchRuns(["COVID-", "\n", "\n", "19"], "covid-19")).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});
