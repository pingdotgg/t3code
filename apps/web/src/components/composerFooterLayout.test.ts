import { describe, expect, it } from "vite-plus/test";
import {
  resolveDraftHeroEditorMaxHeight,
  resolveRestingComposerControlsLayout,
} from "./composerFooterLayout";

describe("progressive composer controls", () => {
  const measurement = {
    gap: 4,
    naturalFixedWidth: 140,
    minimumFixedWidth: 80,
    blockWidths: [80, 140],
    iconOnlyBlockWidths: [40, 60],
    overflowWidth: 24,
  };

  it("settles through fractional label-width changes at each threshold", () => {
    for (const hostWidth of [368, 288, 248]) {
      let previous = resolveRestingComposerControlsLayout({ ...measurement, hostWidth });
      for (let index = 0; index < 10; index += 1) {
        const next = resolveRestingComposerControlsLayout({
          ...measurement,
          hostWidth,
          previous,
          naturalFixedWidth: 140 + (index % 2) * 0.5,
        });
        if (index > 1) expect(next).toEqual(previous);
        previous = next;
      }
    }
  });
});

describe("new thread heading room", () => {
  // A 318px stack around a 208px editor, under a 68px heading.
  const composer = { stackHeight: 318, headlineHeight: 68, editorHeight: 208 };

  it("stops the editor where the heading would leave the pane", () => {
    expect(resolveDraftHeroEditorMaxHeight({ ...composer, availableHeight: 345 })).toBe(167);
  });

  it("gives the same limit once the editor has shrunk to it", () => {
    const shrunk = { ...composer, stackHeight: 277, editorHeight: 167 };
    expect(resolveDraftHeroEditorMaxHeight({ ...shrunk, availableHeight: 345 })).toBe(167);
  });
});
