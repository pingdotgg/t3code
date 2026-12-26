import { describe, expect, it } from "vite-plus/test";

import { resolveChatCanvasLayout } from "./chatCanvasLayout.ts";
import {
  PREVIEW_MINI_PLAYER_EDGE_GAP as gap,
  resolvePreviewMiniPlayerFrame,
} from "./previewMiniPlayerLayout.ts";

const container = { width: 1_000, height: 700 };
const source = { width: 1_600, height: 1_000 };
const composer = { left: 100, right: 900, height: 150 };

describe("chat canvas layout", () => {
  const player = { key: "t", width: 320, position: null, source };
  const resolve = (
    width: number,
    preview: Parameters<typeof resolveChatCanvasLayout>[0]["preview"],
  ) => resolveChatCanvasLayout({ container: { width, height: 900 }, preview });

  it("moves chat right of a resized player on the left, as apps/web (#51879)", () => {
    const at = (
      width: number,
      x: number,
      detailsCard?: { left: number; right: number; bottom: number },
    ) =>
      resolveChatCanvasLayout({
        container: { width, height: 900 },
        composerHeight: 180,
        preview: {
          ...player,
          width: 240,
          source: { width: 1_600, height: 1_000 },
          position: { x, y: 200 },
        },
        ...(detailsCard === undefined ? {} : { detailsCard }),
      });
    expect(at(953, 12).chat).toEqual({ left: 264, width: 641, insetStart: 216, insetEnd: 0 });
    expect(at(953, 300).chat).toEqual({ left: 265, width: 640, insetStart: 217, insetEnd: 0 });
    expect(at(1_600, 12).chat).toEqual(resolve(1_600, null).chat);
    expect(
      at(1_228, 12, { left: 1_228 - 12 - 264, right: 1_228 - 12, bottom: 300 }).chat,
    ).toMatchObject({ left: 264, insetStart: 216 });
  });

  it("widens inline HTML after a player on the left of chat, as apps/web (#52107)", () => {
    const result = resolveChatCanvasLayout({
      container: { width: 1_600, height: 900 },
      composerHeight: 180,
      maxHtmlPreviewWidth: 1_152,
      preview: { ...player, width: 240, position: { x: 12, y: 200 } },
    });
    const frame = result.frame!;
    expect(frame.x + frame.width).toBeLessThan(result.chat.left);
    expect(result.htmlPreview.width).toBeGreaterThan(result.chat.width);
    expect(result.htmlPreview.left).toBeGreaterThanOrEqual(frame.x + frame.width + 12);
  });
});

describe("resolvePreviewMiniPlayerFrame", () => {
  it("fits a default-size player between the find bar and the composer, as apps/web (#52861)", () => {
    const frame = (position: { x: number; y: number } | null, findBarBottom = 100) =>
      resolvePreviewMiniPlayerFrame({
        width: null,
        position,
        source: { width: 390, height: 844 },
        container,
        obstacles: {
          composer: { ...composer, height: 300 },
          detailsCard: { left: 100, right: 988, bottom: findBarBottom },
        },
      });
    expect(frame({ x: 600, y: 300 })).toEqual({ x: 600, y: 100 + gap, width: 128, height: 276 });
    expect(frame(null)).toEqual({ x: 860, y: 100 + gap, width: 128, height: 276 });
    expect(frame({ x: 600, y: 300 }, 300)).toMatchObject({ width: 148, height: 320 });
  });

  it("holds the control bar below a full-width picture, short of height giving up picture height", () => {
    const frame = (height: number) =>
      resolvePreviewMiniPlayerFrame({
        width: 320,
        position: { x: 0, y: 0 },
        source: { ...source, barHeight: 40 },
        container: { width: 1_000, height },
      });
    // The picture keeps the page's shape across the whole width, with the bar under it.
    expect(frame(700)).toMatchObject({ width: 320, height: 240 });
    // Without room for both, the frame narrows only to the width the bar's controls need.
    expect(frame(180 + gap * 2)).toMatchObject({ width: 240, height: 180 });
  });
});
