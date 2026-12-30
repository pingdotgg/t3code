import { describe, expect, it } from "vite-plus/test";

import { holdReplacedOffer, nextComposerTextSize } from "./composerTextSize.logic.ts";

const metrics = { lineHeight: 23, minMeasurableWidth: 48 };

describe("nextComposerTextSize", () => {
  it("collapses a draft whose line break expanded it before the inline slot was measured", () => {
    // A restored two-line draft in a slot still too narrow to measure.
    const expanded = nextComposerTextSize(
      { height: 23, expanded: false, inlineWidth: 0, replacedOffer: null },
      { width: 20, height: 46, viewWidth: 20 },
      "one\ntwo",
      metrics,
    );
    expect(expanded).toEqual({ height: 23, expanded: true, inlineWidth: 0, replacedOffer: null });

    const short = nextComposerTextSize(
      expanded,
      { width: 30, height: 23, viewWidth: 300 },
      "one",
      metrics,
    );
    expect(short.expanded).toBe(false);

    // The inline slot then measures itself, so a draft too wide for it expands and stays so.
    const wide = nextComposerTextSize(
      short,
      { width: 200, height: 46, viewWidth: 200 },
      "a draft that wraps in the slot",
      metrics,
    );
    expect(wide).toEqual({ height: 46, expanded: true, inlineWidth: 200, replacedOffer: null });
    expect(
      nextComposerTextSize(
        wide,
        { width: 250, height: 23, viewWidth: 300 },
        "a draft that wraps in the slot",
        metrics,
      ).expanded,
    ).toBe(true);
  });

  it("keeps a wrapped offer's row under the draft typed over it, at the width it was measured", () => {
    const offer = { height: 69, expanded: true, inlineWidth: 200, replacedOffer: null };
    // Without the hold, the first character fits inline and the row collapses.
    expect(
      nextComposerTextSize(offer, { width: 10, height: 23, viewWidth: 300 }, "x", metrics).expanded,
    ).toBe(false);

    const typed = nextComposerTextSize(
      holdReplacedOffer(offer),
      { width: 10, height: 23, viewWidth: 300 },
      "x",
      metrics,
    );
    expect(typed).toEqual({
      height: 23,
      expanded: true,
      inlineWidth: 200,
      replacedOffer: { height: 69, viewWidth: 300 },
    });

    // A rotation: the offer's height was for the old width, so the draft sizes itself again.
    expect(
      nextComposerTextSize(typed, { width: 10, height: 23, viewWidth: 600 }, "x", metrics),
    ).toEqual({ height: 23, expanded: false, inlineWidth: 200, replacedOffer: null });
  });

  it("holds nothing for an offer that fits on one line", () => {
    const offer = { height: 23, expanded: false, inlineWidth: 200, replacedOffer: null };
    expect(holdReplacedOffer(offer)).toBe(offer);
  });
});
