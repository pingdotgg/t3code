import { describe, expect, it } from "vite-plus/test";

import { resolveChatCanvasLayout } from "./chatCanvasLayout.ts";
import { stepPreviewMiniPlayerGesture } from "./previewMiniPlayerGesture.ts";
import {
  clampPreviewMiniPlayerPosition,
  PREVIEW_MINI_PLAYER_EDGE_GAP as gap,
  resizePreviewMiniPlayer,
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

  it("opens a fresh player in the bottom-right corner", () => {
    expect(resolve(1_000, { ...player, width: null }).frame).toEqual({
      x: 1_000 - gap - 320,
      y: 900 - gap - 200,
      width: 320,
      height: 200,
    });
  });

  it("stops leftward dragging before the player can push the chat past a 40rem lane", () => {
    const centered = resolve(1_344, null).chat;
    for (const x of [1_100, 800, 700, 400, 12]) {
      const { frame, chat } = resolve(1_344, { ...player, position: { x, y: 500 } });
      expect(frame!.x).toBeGreaterThanOrEqual(700);
      expect(chat.left).toBeLessThanOrEqual(centered.left);
      expect(chat.width).toBeGreaterThanOrEqual(640);
      expect(frame!.x).toBeGreaterThanOrEqual(chat.left + chat.width + gap);
    }
  });

  it("moves the chat left only as far as a details card it would crowd requires", () => {
    const { chat } = resolveChatCanvasLayout({
      container: { width: 1_344, height: 988 },
      maxChatWidth: 736,
      detailsCard: { left: 1_052, right: 1_332, bottom: 339 },
      preview: null,
    });
    expect(chat).toMatchObject({ left: 1_052 - 32 - 736, width: 736 });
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
