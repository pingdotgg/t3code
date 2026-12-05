import { describe, expect, it } from "@effect/vitest";

import {
  ANDROID_READING_MAX_WIDTH,
  CHAT_CONTENT_MAX_WIDTH,
  computeThreadContentInsets,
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
