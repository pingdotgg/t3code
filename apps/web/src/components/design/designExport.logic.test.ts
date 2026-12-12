import type { DesignBoardId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  boardExportFileName,
  collectHttpsCssUrls,
  computeExportCropRect,
  computeExportDimensions,
  DESIGN_COMMENT_BOX_WIDTH,
  DESIGN_ELEMENT_ACTIONS_HEIGHT,
  DESIGN_ELEMENT_ACTIONS_WIDTH,
  elementExportFileName,
  fitBoardInViewport,
  isValidXmlAttributeName,
  layoutDesignSelectionOverlays,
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

describe("computeExportCropRect", () => {
  it("scales integer element rects at 2x", () => {
    const dims = computeExportDimensions(1440, 900);
    expect(computeExportCropRect({ x: 100, y: 50, width: 200, height: 80 }, dims)).toEqual({
      x: 200,
      y: 100,
      width: 400,
      height: 160,
    });
  });

  it("rounds fractional rects outward in canvas pixels", () => {
    const dims = computeExportDimensions(400, 300);
    expect(computeExportCropRect({ x: 10.4, y: 20.6, width: 30.4, height: 15.1 }, dims)).toEqual({
      x: 20,
      y: 41,
      width: 62,
      height: 31,
    });
  });

  it("clamps rects that extend partly outside the board bounds", () => {
    const dims = computeExportDimensions(200, 200);
    expect(computeExportCropRect({ x: -20, y: -5, width: 50, height: 25 }, dims)).toEqual({
      x: 0,
      y: 0,
      width: 60,
      height: 40,
    });
    expect(computeExportCropRect({ x: 180, y: 190, width: 50, height: 50 }, dims)).toEqual({
      x: 360,
      y: 380,
      width: 40,
      height: 20,
    });
  });

  it.each([
    { x: -50, y: 10, width: 40, height: 40 },
    { x: -10, y: 10, width: 10, height: 40 },
    { x: 200, y: 10, width: 40, height: 40 },
    { x: 10, y: -30, width: 40, height: 20 },
    { x: 10, y: 200, width: 40, height: 20 },
    { x: 10.3, y: 10.3, width: 0, height: 20 },
    { x: 10, y: 10, width: 20, height: 0 },
    { x: 10, y: 10, width: -5, height: 20 },
    { x: Number.NaN, y: 10, width: 20, height: 20 },
  ])("returns null for empty or off-board rect %o", (rect) => {
    const dims = computeExportDimensions(200, 200);
    expect(computeExportCropRect(rect, dims)).toBeNull();
  });

  it("uses the capped scale below 2 on a huge board", () => {
    const dims = computeExportDimensions(8000, 8000);
    expect(dims.scale).toBeCloseTo(0.512, 6);
    expect(computeExportCropRect({ x: 100, y: 200, width: 300, height: 400 }, dims)).toEqual({
      x: 51,
      y: 102,
      width: 154,
      height: 206,
    });
    expect(computeExportCropRect({ x: 0, y: 0, width: 8000, height: 8000 }, dims)).toEqual({
      x: 0,
      y: 0,
      width: 4096,
      height: 4096,
    });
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

describe("elementExportFileName", () => {
  it("combines sanitized board id, tag name, and element id", () => {
    expect(elementExportFileName("hero-v2", { tagName: "button", id: "14" })).toBe(
      "hero-v2-button-14.png",
    );
    expect(elementExportFileName("../weird name/", { tagName: "DIV ", id: " 42 " })).toBe(
      "weird-name-div-42.png",
    );
    expect(elementExportFileName("   ", { tagName: "   ", id: "   " })).toBe("board-element.png");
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

describe("layoutDesignSelectionOverlays", () => {
  const assertNoOverlap = (layout: ReturnType<typeof layoutDesignSelectionOverlays>) => {
    if (layout.comment === null) return;
    const actionsRight = layout.actions.left + DESIGN_ELEMENT_ACTIONS_WIDTH;
    const actionsBottom = layout.actions.top + DESIGN_ELEMENT_ACTIONS_HEIGHT;
    const commentRight = layout.comment.left + DESIGN_COMMENT_BOX_WIDTH;
    const commentBottom = layout.comment.top + 160;
    const overlapping =
      layout.actions.left < commentRight &&
      actionsRight > layout.comment.left &&
      layout.actions.top < commentBottom &&
      actionsBottom > layout.comment.top;
    expect(overlapping).toBe(false);
  };

  it("places actions above the element's top-right corner when there is room", () => {
    const layout = layoutDesignSelectionOverlays({
      element: { left: 120, top: 200, width: 100, height: 40 },
      viewport: { width: 600, height: 700 },
      hasCommentBox: true,
    });
    expect(layout.actions).toEqual({ left: 164, top: 164 });
    expect(layout.comment).toEqual({ left: 120, top: 248 });
    assertNoOverlap(layout);
  });

  it("falls back below a small element near the top edge and keeps the comment box clear", () => {
    const layout = layoutDesignSelectionOverlays({
      element: { left: 40, top: 12, width: 80, height: 32 },
      viewport: { width: 600, height: 700 },
      hasCommentBox: true,
    });
    expect(layout.actions).toEqual({ left: 64, top: 50 });
    expect(layout.comment).toEqual({ left: 40, top: 86 });
    assertNoOverlap(layout);
  });

  it("keeps a wide element's comment box unshifted when actions fit to its right below", () => {
    const layout = layoutDesignSelectionOverlays({
      element: { left: 40, top: 12, width: 500, height: 48 },
      viewport: { width: 800, height: 700 },
      hasCommentBox: true,
    });
    expect(layout.actions).toEqual({ left: 484, top: 66 });
    expect(layout.comment).toEqual({ left: 40, top: 68 });
    assertNoOverlap(layout);
  });

  it("places actions below without a comment box in read-only mode", () => {
    const layout = layoutDesignSelectionOverlays({
      element: { left: 40, top: 12, width: 80, height: 32 },
      viewport: { width: 600, height: 700 },
      hasCommentBox: false,
    });
    expect(layout.actions).toEqual({ left: 64, top: 50 });
    expect(layout.comment).toBeNull();
  });

  it.each([
    {
      name: "small element near bottom edge",
      element: { left: 100, top: 520, width: 60, height: 40 },
      viewport: { width: 600, height: 600 },
    },
    {
      name: "tall element spanning top to bottom",
      element: { left: 100, top: 10, width: 160, height: 510 },
      viewport: { width: 800, height: 600 },
    },
    {
      name: "full-width element in narrow panel",
      element: { left: 20, top: 20, width: 320, height: 560 },
      viewport: { width: 360, height: 600 },
    },
    {
      name: "tiny zoomed-out element at top-left",
      element: { left: 2, top: 4, width: 6, height: 6 },
      viewport: { width: 400, height: 500 },
    },
  ])(
    "clamps within the viewport without covering the comment box ($name)",
    ({ element, viewport }) => {
      const layout = layoutDesignSelectionOverlays({
        element,
        viewport,
        hasCommentBox: true,
      });
      expect(layout.actions.left).toBeGreaterThanOrEqual(8);
      expect(layout.actions.top).toBeGreaterThanOrEqual(8);
      expect(layout.actions.left + DESIGN_ELEMENT_ACTIONS_WIDTH).toBeLessThanOrEqual(
        viewport.width - 8,
      );
      expect(layout.actions.top + DESIGN_ELEMENT_ACTIONS_HEIGHT).toBeLessThanOrEqual(
        viewport.height - 8,
      );
      assertNoOverlap(layout);
    },
  );
});
