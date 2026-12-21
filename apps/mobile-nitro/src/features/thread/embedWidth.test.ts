import { describe, expect, it } from "@effect/vitest";

import {
  ANDROID_READING_MAX_WIDTH,
  CHAT_CONTENT_MAX_WIDTH,
  clampImageDisplaySize,
  computeThreadContentInsets,
  viewedImageCacheKey,
  viewedImageColumnWidth,
} from "./embedWidth.logic.ts";

describe("computeThreadContentInsets", () => {
  it("preserves asymmetric sidebar and Duo vertical rail safe areas when under max width", () => {
    // iPhone Duo unfolded landscape with sidebar (336pt) on left and Duo rail (96pt) on right.
    const result = computeThreadContentInsets({
      width: 1020,
      safeLeft: 336,
      safeRight: 96,
      splitExpanded: true,
      isAndroid: false,
    });
    expect(result).toEqual({ left: 336, right: 96, contentWidth: 588 });
  });

  it("centers within the usable region between sidebar and rail when wider than CHAT_CONTENT_MAX_WIDTH", () => {
    // iPad Pro 13" landscape (1376pt) with sidebar closed, or wide window with asymmetric insets.
    const result = computeThreadContentInsets({
      width: 1376,
      safeLeft: 20,
      safeRight: 56,
      splitExpanded: true,
      isAndroid: false,
    });
    // usableWidth = 1300 -> extra = floor((1300 - 960) / 2) = 170
    expect(result).toEqual({
      left: 190,
      right: 226,
      contentWidth: CHAT_CONTENT_MAX_WIDTH,
    });
    // Center of [left, width - right] must equal center of [safeLeft, width - safeRight].
    const safeCenter = (20 + (1376 - 56)) / 2;
    const contentCenter = (result.left + (1376 - result.right)) / 2;
    expect(contentCenter).toBe(safeCenter);
  });

  it("does not cap width on compact iPhone screens", () => {
    const result = computeThreadContentInsets({
      width: 430,
      safeLeft: 0,
      safeRight: 0,
      splitExpanded: false,
      isAndroid: false,
    });
    expect(result).toEqual({ left: 0, right: 0, contentWidth: 430 });
  });

  it("caps Android reading width and centers within safe areas", () => {
    const result = computeThreadContentInsets({
      width: 900,
      safeLeft: 40,
      safeRight: 20,
      splitExpanded: false,
      isAndroid: true,
    });
    // usableWidth = 840 -> extra = (840 - 640) / 2 = 100
    expect(result).toEqual({
      left: 140,
      right: 120,
      contentWidth: ANDROID_READING_MAX_WIDTH,
    });
  });
});

describe("viewedImageColumnWidth", () => {
  it("clamps invalid inputs to 0 and floors valid widths", () => {
    for (const [w, g] of [
      [0, 8],
      [7, 8],
      [-20, 8],
      [NaN, 8],
      [Infinity, 8],
      [300, NaN],
      [300, -Infinity],
    ] as const) {
      expect(viewedImageColumnWidth(w, g)).toBe(0);
    }
    expect(viewedImageColumnWidth(300, 8)).toBe(146);
    expect(viewedImageColumnWidth(301, 8)).toBe(146);
  });
});

describe("clampImageDisplaySize", () => {
  it("clamps invalid widths and sources and scales within maxSide", () => {
    const zero = { width: 0, height: 0 };
    for (const w of [-4, NaN, Infinity]) {
      expect(clampImageDisplaySize(w, undefined)).toEqual(zero);
    }
    expect(clampImageDisplaySize(-4, { width: 100, height: 100 })).toEqual(zero);
    for (const s of [
      undefined,
      { width: 0, height: 100 },
      { width: -10, height: 100 },
      { width: NaN, height: 100 },
      { width: 100, height: Infinity },
    ]) {
      expect(clampImageDisplaySize(200, s)).toEqual({ width: 200, height: 113 });
    }
    expect(clampImageDisplaySize(200, { width: 1000, height: 500 })).toEqual({
      width: 200,
      height: 100,
    });
    expect(clampImageDisplaySize(600, { width: 1000, height: 500 })).toEqual({
      width: 480,
      height: 240,
    });
    expect(clampImageDisplaySize(600, { width: 500, height: 1000 })).toEqual({
      width: 240,
      height: 480,
    });
    expect(clampImageDisplaySize(600, { width: 100, height: 80 })).toEqual({
      width: 100,
      height: 80,
    });
    expect(clampImageDisplaySize(600, { width: 1000, height: 500 }, 240)).toEqual({
      width: 240,
      height: 120,
    });
    expect(clampImageDisplaySize(200, { width: 1000, height: 500 }, NaN)).toEqual(zero);
  });
});

describe("viewedImageCacheKey", () => {
  it("scopes keys by environment, tag, threadId, and path", () => {
    const base = { _tag: "media-file", threadId: "t1", path: "docs/a.png" };
    expect(viewedImageCacheKey("e1", base)).toBe("e1:media-file:t1:docs/a.png");
    expect(viewedImageCacheKey("e1", { ...base, threadId: "t2" })).not.toBe(
      viewedImageCacheKey("e1", base),
    );
    expect(viewedImageCacheKey("e1", { ...base, _tag: "workspace-file" })).not.toBe(
      viewedImageCacheKey("e1", base),
    );
    expect(viewedImageCacheKey("e2", base)).not.toBe(viewedImageCacheKey("e1", base));
    expect(viewedImageCacheKey("e1", { _tag: "draft-workspace-file", path: "docs/a.png" })).toBe(
      "e1:draft-workspace-file::docs/a.png",
    );
  });
});
