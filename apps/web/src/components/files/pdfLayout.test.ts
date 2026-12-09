import { describe, expect, it } from "vite-plus/test";
import {
  currentPdfPage,
  foldPdfPageText,
  pdfFindIncludes,
  pdfFindMatchRuns,
  pdfPageOffsets,
  pdfPageScrollTop,
  pdfPageText,
  pdfPageWidth,
  pdfRestoredScrollTop,
  stepPdfZoom,
  visiblePdfPages,
} from "./pdfLayout";

describe("pdfPageWidth", () => {
  it("fits the page to the viewport minus its gutters until a zoom is chosen", () => {
    expect(pdfPageWidth(500, 612, null)).toEqual({ width: 468, scale: 468 / 612 });
    expect(pdfPageWidth(500, 612, 1.5)).toEqual({ width: 918, scale: 1.5 });
  });

  it("never collapses below one pixel in a tiny viewport", () => {
    expect(pdfPageWidth(10, 612, null).width).toBe(1);
  });
});

describe("stepPdfZoom", () => {
  it("steps by a quarter and clamps to 25%..300%", () => {
    expect(stepPdfZoom(1, 1)).toBe(1.25);
    expect(stepPdfZoom(1, -1)).toBe(0.75);
    expect(stepPdfZoom(2.9, 1)).toBe(3);
    expect(stepPdfZoom(0.3, -1)).toBe(0.25);
  });

  it("starts from the fit-width scale when no zoom is set", () => {
    const { scale } = pdfPageWidth(500, 612, null);
    expect(stepPdfZoom(scale, 1)).toBeCloseTo(468 / 612 + 0.25);
  });
});

describe("mixed-height page layout", () => {
  // A short banner page, a letter page, then a page half as tall as it is wide.
  const ratios = [140 / 612, 792 / 612, 306 / 612];
  const width = 612;
  const offsets = pdfPageOffsets(ratios, width);

  it("stacks pages with a gap before, between, and after them", () => {
    expect(offsets).toEqual([16, 172, 980, 1302]);
  });

  it("reports the page whose bottom is past the top gutter as current", () => {
    expect(currentPdfPage(offsets, 3, 0)).toBe(0);
    expect(currentPdfPage(offsets, 3, 154)).toBe(0);
    expect(currentPdfPage(offsets, 3, 155)).toBe(1);
    expect(currentPdfPage(offsets, 3, 962)).toBe(1);
    expect(currentPdfPage(offsets, 3, 964)).toBe(2);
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
    // Both edges are inclusive. Move one pixel past the first page to unmount it.
    expect(indexes(272, 100)).toEqual([0, 1]);
    expect(indexes(273, 100)).toEqual([1]);
    expect(indexes(680, 100)).toEqual([1, 2]);
    expect(indexes(2000, 100)).toEqual([]);
    expect(indexes(1100, 100)).toEqual([2]);
    expect(indexes(1100, 900)).toEqual([1, 2]);
    // Page 2 starts 180px (1.8 viewports) below the visible bottom of 800.
    expect(indexes(700, 100)).toEqual([1, 2]);
    expect(visiblePdfPages(ratios, offsets, 0, 100)[0]).toEqual({ index: 0, ratio: ratios[0] });
  });

  it("scales offsets with the page width when zoomed", () => {
    expect(pdfPageOffsets(ratios, width * 2)).toEqual([16, 312, 1912, 2540]);
  });

  it("restores a saved spot scaled to the new width and kept inside pages that remain", () => {
    expect(pdfRestoredScrollTop(ratios, width, { page: 1, offset: 100 })).toBe(256);
    expect(pdfRestoredScrollTop(ratios, width * 2, { page: 1, offset: 100 }, width)).toBe(496);
    // A page that shrank keeps the reader on its last pixel; a removed page falls back to the last.
    expect(pdfRestoredScrollTop(ratios, width, { page: 2, offset: 600 })).toBe(964 + 305);
    expect(pdfRestoredScrollTop(ratios.slice(0, 2), width, { page: 2, offset: 0 })).toBe(156);
  });
});

describe("pdfPageText", () => {
  it("joins text items, adds line ends, and skips marked content", () => {
    expect(
      pdfPageText([
        { str: "Quarter", hasEOL: false },
        { type: "beginMarkedContent" },
        { str: "ly outlook", hasEOL: true },
        { str: "Next", hasEOL: false },
      ]),
    ).toBe("Quarterly outlook\nNext");
  });
});

describe("pdfFindMatchRuns", () => {
  it("marks non-overlapping matches across empty spans without crossing whitespace", () => {
    expect(pdfFindMatchRuns(["a", "", "A", "a"], "aa")).toEqual([true, false, true, false]);
    expect(pdfFindMatchRuns(["\tA", "a   a", "\na", "a"], "AA")).toEqual([true, true, true, true]);
    expect(pdfFindMatchRuns(["A", " ", "a"], "aa")).toEqual([false, false, false]);
    expect(pdfFindMatchRuns(["ab-", "\n", "cd"], "abcd")).toEqual([true, false, true]);
  });

  it("highlights every run a match spans when a word is split across spans", () => {
    expect(pdfFindMatchRuns(["Quarter", "ly outlook", " for Q3"], "quarterly OUTLOOK")).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("highlights each separate match", () => {
    expect(pdfFindMatchRuns(["risk", " and ", "budget", " ", "Risk"], "risk")).toEqual([
      true,
      false,
      false,
      false,
      true,
    ]);
  });

  it("matches a space in the query across a line end", () => {
    expect(
      pdfFindMatchRuns(["Q3 quarterly", "\n", "outlook", " ahead"], "quarterly outlook"),
    ).toEqual([true, true, true, false]);
  });

  it("matches a word hyphenated across a line end", () => {
    expect(pdfFindMatchRuns(["the quar-", "\n", "terly report"], "quarterly")).toEqual([
      true,
      false,
      true,
    ]);
  });

  it("drops a line-end hyphen after a letter outside the BMP", () => {
    expect(pdfFindMatchRuns(["\u{10400}-", "\n", "\u{10401}"], "\u{10400}\u{10401}")).toEqual([
      true,
      false,
      true,
    ]);
  });

  it("finds the same pages the highlights do", () => {
    const page = foldPdfPageText("Q3 quarterly\noutlook ahead, the quar-\nterly report");
    expect(pdfFindIncludes(page, "Quarterly  OUTLOOK")).toBe(true);
    expect(pdfFindIncludes(page, "quarterly report")).toBe(true);
    expect(pdfFindIncludes(page, "bud-get")).toBe(false);
    expect(pdfFindIncludes(page, " ")).toBe(false);
    expect(pdfFindIncludes(foldPdfPageText("Q3 Quarterly\noutlook"), "QUARTERLY")).toBe(true);

    expect(pdfFindIncludes(foldPdfPageText("Milk: ½ cup"), "1/2 cup")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("1/4 cup"), "¼ cup")).toBe(true);
    expect(pdfFindMatchRuns(["¾", " cup", " flour"], "3/4 cup")).toEqual([true, true, false]);

    expect(pdfFindIncludes(foldPdfPageText("ΟΣ"), "οσ")).toBe(true);
    expect(pdfFindMatchRuns(["Ο", "Σ"], "ΟΣ")).toEqual([true, true]);
  });

  it("matches straight quotes typed for typeset curly ones", () => {
    expect(pdfFindMatchRuns(["We don\u2019t ", "ship \u201cbeta\u201d"], "don't")).toEqual([
      true,
      false,
    ]);
    expect(pdfFindMatchRuns(["We don\u2019t ", "ship \u201cbeta\u201d"], '"beta"')).toEqual([
      false,
      true,
    ]);
    expect(
      pdfFindIncludes(foldPdfPageText("We don\u2019t ship \u201cbeta\u201d"), 'don\'t ship "beta"'),
    ).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("We don't ship"), "don\u2019t")).toBe(true);
  });

  it("highlights nothing for a blank or missing query", () => {
    expect(pdfFindMatchRuns(["a b", "c"], " ")).toEqual([false, false]);
    expect(pdfFindMatchRuns(["a b", "c"], "")).toEqual([false, false]);
    expect(pdfFindMatchRuns(["a b", "c"], "zzz")).toEqual([false, false]);
  });

  it("finds fullwidth codes and pasted ligatures without folding superscripts", () => {
    expect(pdfFindIncludes(foldPdfPageText("Part ＸＲ１０７"), "xr107")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("XR107"), "ｘｒ１０７")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("office"), "oﬃce")).toBe(true);
    expect(pdfFindMatchRuns(["an ", "oﬃ", "ce", " job"], "office")).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(pdfFindMatchRuns(["Ｃａｆｅ", "\u0301", " noir"], "café")).toEqual([true, true, false]);
    expect(pdfFindIncludes(foldPdfPageText("10²"), "102")).toBe(false);
  });

  it("finds a typeset hyphen typed as a plain one, as pdf.js does", () => {
    expect(pdfFindIncludes(foldPdfPageText("COVID\u201019 cases rose"), "covid-19 cases")).toBe(
      true,
    );
    expect(pdfFindMatchRuns(["the post\u2010", "war years"], "post-war")).toEqual([true, true]);
    expect(pdfFindIncludes(foldPdfPageText("Wi\u2011Fi only"), "wi-fi")).toBe(true);
  });

  it("finds a Turkish dotted capital I typed as a plain i", () => {
    expect(pdfFindIncludes(foldPdfPageText("İSTANBUL Şubesi"), "istanbul")).toBe(true);
    expect(pdfFindMatchRuns(["Merkez: ", "İzmir"], "izmir")).toEqual([false, true]);
    expect(pdfFindIncludes(foldPdfPageText("İzmir"), "İZMİR")).toBe(true);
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

  it("finds and highlights an accent stored apart from its letter", () => {
    expect(pdfFindIncludes(foldPdfPageText("Cafe\u0301 au lait"), "caf\u00e9")).toBe(true);
    expect(pdfFindMatchRuns(["Cafe", "\u0301 au lait"], "caf\u00e9")).toEqual([true, true]);
    expect(pdfFindMatchRuns(["Cafe", "\u0301"], "cafe")).toEqual([false, false]);
    // NFC swaps the shadda and the fatha; neither joins the letter the match ends on.
    expect(pdfFindMatchRuns(["مد\u0651", "\u064e النص"], "مد")).toEqual([true, false]);
    // Capital iota takes only the diaeresis; lowercase iota takes the acute too.
    expect(pdfFindIncludes(foldPdfPageText("ΜΑΙ\u0308\u0301ΟΥ"), "μα\u0390ου")).toBe(true);
    expect(pdfFindMatchRuns(["ΜΑΙ", "\u0308", "\u0301ΟΥ"], "μαι\u0308\u0301ου")).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("joins Chinese and Japanese words wrapped across lines without a space", () => {
    expect(pdfFindIncludes(foldPdfPageText("季度\n报告"), "季度报告")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("四半期\nレポート"), "四半期レポート")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("季度 报告"), "季度报告")).toBe(false);
    expect(pdfFindIncludes(foldPdfPageText("人々\nの暮らし"), "人々の暮らし")).toBe(true);
    expect(pdfFindMatchRuns(["前文", "季度", "\n", "报告"], "季度报告")).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });

  it("keeps line-end hyphens in names like Wi-Fi and COVID-19", () => {
    expect(pdfFindIncludes(foldPdfPageText("Wi-\nFi"), "wi-fi")).toBe(true);
    expect(pdfFindMatchRuns(["Wi-", "\n", "Fi"], "Wi-Fi")).toEqual([true, false, true]);
    const page = foldPdfPageText("cases of COVID-\n19 rose in 2020-\n2021");
    expect(pdfFindIncludes(page, "COVID-19")).toBe(true);
    expect(pdfFindIncludes(page, "2020-2021")).toBe(true);
    expect(pdfFindIncludes(page, "COVID- 19")).toBe(false);
    expect(pdfFindMatchRuns(["see GPT-", "\n", "4 here"], "gpt-4")).toEqual([true, false, true]);
    expect(pdfFindIncludes(foldPdfPageText("a list -\nitem"), "list - item")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("COVID-\n\n19"), "COVID-19")).toBe(false);
    expect(pdfFindMatchRuns(["COVID-", "\n", "\n", "19"], "covid-19")).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(pdfFindIncludes(foldPdfPageText("foo-\n-\nbar"), "foo--bar")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("foo-\n-\nbar"), "- bar")).toBe(false);
  });
});
