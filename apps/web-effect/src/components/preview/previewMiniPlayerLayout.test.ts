import { describe, expect, it } from "vite-plus/test";

import { stepPreviewMiniPlayerGesture } from "./previewMiniPlayerGesture.ts";
import {
  clampPreviewMiniPlayerPosition,
  PREVIEW_MINI_PLAYER_EDGE_GAP as gap,
  placePreviewMiniPlayer,
  resizePreviewMiniPlayer,
} from "./previewMiniPlayerLayout.ts";

const container = { width: 1_000, height: 700 };
const source = { width: 1_600, height: 1_000 };
const composer = { left: 100, right: 900, height: 150 };
const detailsCard = { left: 680, right: 988, bottom: 260 };

describe("placePreviewMiniPlayer", () => {
  it("opens a fresh player in the bottom-right corner", () => {
    expect(placePreviewMiniPlayer({ width: null, position: null, source, container })).toEqual({
      x: 1_000 - gap - 320,
      y: 700 - gap - 200,
      width: 320,
      height: 200,
    });
  });

  it("opens left of a details card that reaches the corner", () => {
    const tallCard = { ...detailsCard, bottom: 600 };
    expect(
      placePreviewMiniPlayer({
        width: null,
        position: null,
        source,
        container,
        obstacles: { composer: null, detailsCard: tallCard },
      }),
    ).toEqual({ x: 680 - gap - 320, y: 700 - gap - 200, width: 320, height: 200 });
  });

  it("keeps a stored frame inside a container that shrank under it", () => {
    expect(
      placePreviewMiniPlayer({
        width: 320,
        position: { x: 900, y: 600 },
        source,
        container: { width: 600, height: 400 },
      }),
    ).toEqual({ x: 600 - gap - 320, y: 400 - gap - 200, width: 320, height: 200 });
  });
});

describe("clampPreviewMiniPlayerPosition", () => {
  it("slides sideways past the composer when that is the shorter move", () => {
    expect(
      clampPreviewMiniPlayerPosition(
        { x: 850, y: 500 },
        container,
        { width: 60, height: 150 },
        { composer, detailsCard: null },
      ),
    ).toEqual({ x: composer.right + gap, y: 500 });
  });
});

describe("resizePreviewMiniPlayer", () => {
  it("projects corner motion onto the aspect-ratio diagonal", () => {
    expect(
      resizePreviewMiniPlayer({
        start: { x: 300, y: 200, width: 320, height: 200 },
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

describe("stepPreviewMiniPlayerGesture", () => {
  const gesture = {
    pointerId: 1,
    pointerType: "mouse",
    pointerX: 500,
    pointerY: 300,
    frame: { x: 400, y: 300, width: 320, height: 200 },
    direction: null,
    source,
    moved: false,
  };
  const pointer = { pointerId: 1, buttons: 1, clientX: 500, clientY: 300 };

  it("drags inside the container once past the tap slop", () => {
    expect(stepPreviewMiniPlayerGesture(gesture, { ...pointer, clientX: 503 }, container)).toEqual({
      kind: "ignore",
    });
    expect(
      stepPreviewMiniPlayerGesture(gesture, { ...pointer, clientX: 900, clientY: 900 }, container),
    ).toEqual({ kind: "move", position: { x: 1_000 - gap - 320, y: 700 - gap - 200 } });
  });

  it("ends on a move without the primary button", () => {
    expect(
      stepPreviewMiniPlayerGesture(gesture, { ...pointer, buttons: 0, clientX: 600 }, container),
    ).toEqual({ kind: "end" });
  });
});
