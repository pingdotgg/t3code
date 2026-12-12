import type { DesignBoardId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  boardExportFileName,
  collectHttpsCssUrls,
  computeExportDimensions,
  fitBoardInViewport,
  isValidXmlAttributeName,
  MAX_EXPORT_CANVAS_AREA,
  MAX_EXPORT_CANVAS_SIDE,
  rewriteCssUrls,
  stepBoardId,
  stripInvalidXmlChars,
  TRANSPARENT_PIXEL_DATA_URL,
} from "./designExport.logic";

describe("computeExportDimensions", () => {
  it("exports standard boards at exact 2x dimensions", () => {
    expect(computeExportDimensions(1440, 900)).toEqual({
      width: 1440,
      height: 900,
      scale: 2,
      canvasWidth: 2880,
      canvasHeight: 1800,
    });
  });

  it.each([
    [8000, 8000],
    [8000, 1000],
    [1440, 6000],
    [8000, 100],
    [100, 8000],
  ])("clamps %ix%i within browser canvas side and area limits", (width, height) => {
    const result = computeExportDimensions(width, height);
    expect(result.scale).toBeGreaterThan(0);
    expect(result.scale).toBeLessThanOrEqual(2);
    expect(result.canvasWidth).toBeLessThanOrEqual(MAX_EXPORT_CANVAS_SIDE);
    expect(result.canvasHeight).toBeLessThanOrEqual(MAX_EXPORT_CANVAS_SIDE);
    expect(result.canvasWidth * result.canvasHeight).toBeLessThanOrEqual(MAX_EXPORT_CANVAS_AREA);
  });

  it("reduces 8000x8000 to fit the 16M pixel canvas ceiling", () => {
    const result = computeExportDimensions(8000, 8000);
    expect(result.canvasWidth).toBe(4096);
    expect(result.canvasHeight).toBe(4096);
  });
});

describe("boardExportFileName", () => {
  it("preserves valid board ids and sanitizes unsafe characters", () => {
    expect(boardExportFileName("hero-v2", "png")).toBe("hero-v2.png");
    expect(boardExportFileName("pricing-card", "html")).toBe("pricing-card.html");
    expect(boardExportFileName("../weird name/", "png")).toBe("weird-name.png");
    expect(boardExportFileName("   ", "png")).toBe("board.png");
  });
});

describe("XML and CSS sanitization helpers", () => {
  it("strips XML-forbidden control characters while keeping tabs and newlines", () => {
    expect(stripInvalidXmlChars("a\u0000b\u0008c\td\ne\rf\u001Fg")).toBe("abc\td\ne\rfg");
  });

  it("accepts valid XML attribute names and rejects HTML5 framework shorthands", () => {
    expect(isValidXmlAttributeName("class")).toBe(true);
    expect(isValidXmlAttributeName("data-k2-id")).toBe(true);
    expect(isValidXmlAttributeName("xlink:href")).toBe(true);
    expect(isValidXmlAttributeName("xmlns:svg")).toBe(true);
    expect(isValidXmlAttributeName("@click")).toBe(false);
    expect(isValidXmlAttributeName(":disabled")).toBe(false);
    expect(isValidXmlAttributeName("123bad")).toBe(false);
  });

  it("extracts https CSS urls while stripping @font-face and @import rules", () => {
    const css = `
      @import url("https://fonts.googleapis.com/css2?family=Inter");
      @font-face { font-family: Custom; src: url("https://cdn.example/font.woff2"); }
      .hero { background: #111 url('https://img.example/a.png') center/cover, url(data:image/png;base64,AA==); }
      .card { background-image: url(https://img.example/b.jpg); }
    `;
    expect(collectHttpsCssUrls(css)).toEqual([
      "https://img.example/a.png",
      "https://img.example/b.jpg",
    ]);

    const rewritten = rewriteCssUrls(
      css,
      new Map([
        ["https://img.example/a.png", "data:image/png;base64,INLINE"],
        ["https://img.example/b.jpg", null],
      ]),
    );
    expect(rewritten).not.toContain("@import");
    expect(rewritten).not.toContain("@font-face");
    expect(rewritten).toContain('url("data:image/png;base64,INLINE")');
    expect(rewritten).toContain("url(data:image/png;base64,AA==)");
    expect(rewritten).toContain(`url("${TRANSPARENT_PIXEL_DATA_URL}")`);
  });
});

describe("fitBoardInViewport", () => {
  it("scales large boards to fit with margins and centers them", () => {
    const fit = fitBoardInViewport({ width: 1440, height: 900 }, { width: 784, height: 600 }, 32);
    expect(fit.scale).toBeCloseTo(0.5, 5);
    expect(fit.x).toBeCloseTo(32, 5);
    expect(fit.y).toBeCloseTo(75, 5);
  });

  it("does not enlarge boards smaller than the viewport past 100%", () => {
    const fit = fitBoardInViewport({ width: 390, height: 400 }, { width: 1200, height: 800 }, 32);
    expect(fit.scale).toBe(1);
    expect(fit.x).toBe(405);
    expect(fit.y).toBe(200);
  });
});

describe("stepBoardId", () => {
  const boards = [
    { id: "a" as DesignBoardId },
    { id: "b" as DesignBoardId },
    { id: "c" as DesignBoardId },
  ];

  it("wraps around cleanly in both directions", () => {
    expect(stepBoardId(boards, "a" as DesignBoardId, 1)).toBe("b");
    expect(stepBoardId(boards, "c" as DesignBoardId, 1)).toBe("a");
    expect(stepBoardId(boards, "a" as DesignBoardId, -1)).toBe("c");
  });
});
