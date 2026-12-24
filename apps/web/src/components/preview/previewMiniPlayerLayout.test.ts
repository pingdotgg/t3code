import { describe, expect, it } from "vite-plus/test";

import {
  clampPreviewMiniPlayerPosition,
  PREVIEW_MINI_PLAYER_EDGE_GAP,
  type PreviewMiniPlayerObstacles,
  resizePreviewMiniPlayer,
  resolvePreviewMiniPlayerFrame,
} from "./previewMiniPlayerLayout";

const container = { width: 1_000, height: 700 };
const source = { width: 1_600, height: 1_000 };
const gap = PREVIEW_MINI_PLAYER_EDGE_GAP;
const composer = { left: 100, right: 900, height: 150 };
const obstacles: PreviewMiniPlayerObstacles = { composer, detailsCard: null };
const tallComposer: PreviewMiniPlayerObstacles = {
  composer: { ...composer, height: 300 },
  detailsCard: null,
};

describe("resolvePreviewMiniPlayerFrame", () => {
  it("fits a portrait phone's default preview inside the default box", () => {
    expect(
      resolvePreviewMiniPlayerFrame({
        width: null,
        position: null,
        source: { width: 390, height: 844 },
        container,
      }),
    ).toMatchObject({ width: 148, height: 320 });
  });

  it("shrinks to the space above the composer without losing the stored width", () => {
    const frame = resolvePreviewMiniPlayerFrame({
      width: 800,
      position: { x: 100, y: 80 },
      source,
      container,
      obstacles: tallComposer,
    });
    expect(frame).toEqual({ x: 100, y: PREVIEW_MINI_PLAYER_EDGE_GAP, width: 602, height: 376 });
  });

  it("fits a default-size player between the find bar and the composer", () => {
    const frame = (position: { x: number; y: number } | null, findBarBottom = 100) =>
      resolvePreviewMiniPlayerFrame({
        width: null,
        position,
        source: { width: 390, height: 844 },
        container,
        obstacles: {
          ...tallComposer,
          detailsCard: { left: 100, right: 988, bottom: findBarBottom },
        },
      });
    expect(frame({ x: 600, y: 300 })).toEqual({ x: 600, y: 100 + gap, width: 128, height: 276 });
    expect(frame(null)).toEqual({ x: 860, y: 100 + gap, width: 128, height: 276 });
    expect(frame({ x: 600, y: 300 }, 300)).toMatchObject({ width: 148, height: 320 });
  });
});

describe("control bar", () => {
  it.each([
    ["wide page", 1_376, 800],
    ["phone page", 390, 844],
  ])("leaves the picture the shape of a %s at every frame size", (_, width, height) => {
    const page = { width, height, barHeight: 33 };
    const pictureGap = (frame: { width: number; height: number }) =>
      Math.abs(frame.height - page.barHeight - (frame.width * height) / width);
    const roundingGap = 0.5 + (0.5 * height) / width;
    for (const stored of [null, 100, 240, 655, 5_000]) {
      const frame = resolvePreviewMiniPlayerFrame({
        width: stored,
        position: null,
        source: page,
        container,
      });
      expect(pictureGap(frame)).toBeLessThanOrEqual(roundingGap);
      expect(frame.height).toBeLessThanOrEqual(container.height - gap * 2);
      for (const direction of ["east", "south", "northwest"] as const) {
        const resize = (delta: { x: number; y: number }) =>
          resizePreviewMiniPlayer({ start: frame, direction, delta, source: page, container });
        expect(pictureGap(resize({ x: -30, y: -20 }))).toBeLessThanOrEqual(roundingGap);
        expect(Math.abs(resize({ x: 0, y: 0 }).width - frame.width)).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("resizePreviewMiniPlayer", () => {
  const start = { x: 300, y: 200, width: 320, height: 200 };

  it("projects corner motion onto the aspect-ratio diagonal", () => {
    expect(
      resizePreviewMiniPlayer({
        start,
        direction: "southeast",
        delta: { x: 20, y: 100 },
        source,
        container,
      }),
    ).toEqual({ x: 300, y: 200, width: 379, height: 237 });
  });

  it("stops at the container edge in the drag direction", () => {
    expect(
      resizePreviewMiniPlayer({
        start: { x: 600, y: 12, width: 320, height: 200 },
        direction: "east",
        delta: { x: 500, y: 0 },
        source,
        container,
      }),
    ).toEqual({ x: 600, y: 12, width: 388, height: 243 });
  });
});

describe("clampPreviewMiniPlayerPosition", () => {
  it("slides sideways past the composer when that is the shorter move", () => {
    expect(
      clampPreviewMiniPlayerPosition(
        { x: 850, y: 500 },
        container,
        { width: 60, height: 150 },
        obstacles,
      ),
    ).toEqual({ x: composer.right + gap, y: 500 });
  });
});
