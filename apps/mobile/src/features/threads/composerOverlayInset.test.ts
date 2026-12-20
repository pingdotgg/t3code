import { describe, expect, it } from "vite-plus/test";

import { resolveComposerOverlayInset } from "./composerOverlayInset";

describe("resolveComposerOverlayInset", () => {
  it("ignores an uninitialized zero animated row height instead of subtracting the measured row", () => {
    expect(
      resolveComposerOverlayInset({
        overlayHeight: 71,
        rowHeight: 43.8,
        animatedRowHeight: 0,
      }),
    ).toBe(71);
  });

  it("preserves full multiline height when layout fires before the animated row height initializes", () => {
    expect(
      resolveComposerOverlayInset({
        overlayHeight: 147,
        rowHeight: 120,
        animatedRowHeight: 0,
      }),
    ).toBe(147);
  });

  it("applies the animated row delta while the editor expands or collapses", () => {
    expect(
      resolveComposerOverlayInset({
        overlayHeight: 147,
        rowHeight: 120,
        animatedRowHeight: 80,
      }),
    ).toBe(107);

    expect(
      resolveComposerOverlayInset({
        overlayHeight: 71,
        rowHeight: 43.8,
        animatedRowHeight: 44,
      }),
    ).toBeCloseTo(71.2, 5);
  });

  it("keeps the overlay height when the editor row is unmounted", () => {
    expect(
      resolveComposerOverlayInset({
        overlayHeight: 32,
        rowHeight: null,
        animatedRowHeight: 44,
      }),
    ).toBe(32);
  });

  it("falls back to onLayout height when native measure returns null or zero", () => {
    expect(
      resolveComposerOverlayInset({
        overlayHeight: null,
        fallbackOverlayHeight: 71,
        rowHeight: 44,
        animatedRowHeight: 80,
      }),
    ).toBe(71);

    expect(
      resolveComposerOverlayInset({
        overlayHeight: 0,
        fallbackOverlayHeight: 71,
        rowHeight: null,
        animatedRowHeight: 0,
      }),
    ).toBe(71);

    expect(
      resolveComposerOverlayInset({
        overlayHeight: null,
        rowHeight: null,
        animatedRowHeight: 44,
      }),
    ).toBeNull();
  });

  it("includes any bottom control offset that lifts the composer above the screen edge", () => {
    expect(
      resolveComposerOverlayInset({
        overlayHeight: 71,
        rowHeight: 44,
        animatedRowHeight: 44,
        bottomOffset: 12,
      }),
    ).toBe(83);
  });
});
