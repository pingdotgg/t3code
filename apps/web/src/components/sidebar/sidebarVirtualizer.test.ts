import { describe, expect, it } from "vite-plus/test";

import {
  buildVirtualSegments,
  computeVirtualOffsets,
  SIDEBAR_LIST_GAP_PX,
} from "./sidebarVirtualizer";

describe("sidebarVirtualizer", () => {
  it("computes prefix offsets using per-item overrides, learned group strides, and fallbacks", () => {
    const items = [
      { key: "a", estimatedStride: 83, strideGroup: "card:83" },
      { key: "b", estimatedStride: 83, strideGroup: "card:83" },
      { key: "c", estimatedStride: 83, strideGroup: "card:83" },
      { key: "d", estimatedStride: 37, strideGroup: "slim" },
    ];
    const measured = new Map([["b", { stride: 103, strideGroup: "card:83" }]]);
    const offsets = computeVirtualOffsets(items, measured, new Map([["card:83", 65]]));
    expect(offsets).toEqual([0, 65, 168, 233, 270]);

    // Changing a row's layout ignores its cached measurement from the previous layout.
    const settled = items.map((item) =>
      item.key === "b" ? { ...item, estimatedStride: 37, strideGroup: "slim" } : item,
    );
    expect(
      computeVirtualOffsets(
        settled,
        measured,
        new Map([
          ["card:83", 65],
          ["slim", 39],
        ]),
      ),
    ).toEqual([0, 65, 104, 169, 208]);
  });

  it("builds pixel-exact spacers around pinned indices with stable keys across scroll shifts", () => {
    const items = Array.from({ length: 10 }, (_, index) => ({
      key: `row-${index}`,
      estimatedStride: 11, // 10px row + 1px flex gap
    }));
    const offsets = computeVirtualOffsets(items, new Map());
    // Visible window [4..5] with pinned indices 0 (above) and 8 (below).
    const segments = buildVirtualSegments(offsets, 4, 5, [0, 8], SIDEBAR_LIST_GAP_PX);
    expect(segments).toEqual([
      { kind: "item", index: 0 },
      { kind: "spacer", key: "__vspacer:before:0", height: 32 }, // 3*11 - 1
      { kind: "item", index: 4 },
      { kind: "item", index: 5 },
      { kind: "spacer", key: "__vspacer:after:0", height: 21 }, // 2*11 - 1
      { kind: "item", index: 8 },
      { kind: "spacer", key: "__vspacer:after:1", height: 10 }, // 1*11 - 1
    ]);

    // Shifting the window keeps spacer keys stable so React updates height in place.
    const shifted = buildVirtualSegments(offsets, 5, 6, [0, 8], SIDEBAR_LIST_GAP_PX);
    expect(shifted).toEqual([
      { kind: "item", index: 0 },
      { kind: "spacer", key: "__vspacer:before:0", height: 43 }, // 4*11 - 1
      { kind: "item", index: 5 },
      { kind: "item", index: 6 },
      { kind: "spacer", key: "__vspacer:after:0", height: 10 }, // 1*11 - 1
      { kind: "item", index: 8 },
      { kind: "spacer", key: "__vspacer:after:1", height: 10 }, // 1*11 - 1
    ]);
  });
});
