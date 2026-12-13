import { describe, expect, it } from "vite-plus/test";

import { nextComposerTextSize } from "./composerTextSize.logic.ts";

const metrics = { lineHeight: 23, minMeasurableWidth: 48 };

describe("nextComposerTextSize", () => {
  it("collapses a draft whose line break expanded it before the inline slot was measured", () => {
    // A restored two-line draft in a slot still too narrow to measure.
    const expanded = nextComposerTextSize(
      { height: 23, expanded: false, inlineWidth: 0 },
      { width: 20, height: 46, viewWidth: 20 },
      "one\ntwo",
      metrics,
    );
    expect(expanded).toEqual({ height: 23, expanded: true, inlineWidth: 0 });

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
    expect(wide).toEqual({ height: 46, expanded: true, inlineWidth: 200 });
    expect(
      nextComposerTextSize(
        wide,
        { width: 250, height: 23, viewWidth: 300 },
        "a draft that wraps in the slot",
        metrics,
      ).expanded,
    ).toBe(true);
  });

  it("keeps an expanded draft's height while its slot is too narrow to measure", () => {
    const expanded = { height: 46, expanded: true, inlineWidth: 200 };
    expect(
      nextComposerTextSize(expanded, { width: 0, height: 230, viewWidth: 20 }, "one\ntwo", metrics),
    ).toBe(expanded);
    expect(
      nextComposerTextSize(expanded, { width: 0, height: 92, viewWidth: 20 }, "", metrics),
    ).toEqual({ height: 23, expanded: false, inlineWidth: 200 });
  });
});
