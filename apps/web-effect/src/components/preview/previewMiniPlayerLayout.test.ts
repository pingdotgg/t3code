import { describe, expect, it } from "vite-plus/test";

import { resolveChatCanvasLayout } from "./chatCanvasLayout.ts";
import { stepPreviewMiniPlayerGesture } from "./previewMiniPlayerGesture.ts";
import {
  clampPreviewMiniPlayerPosition,
  PREVIEW_MINI_PLAYER_EDGE_GAP as gap,
  resizePreviewMiniPlayer,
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
      const { frame, chat } = resolve(1_344, { ...player, width: null, position: { x, y: 500 } });
      expect(frame!.x).toBeGreaterThanOrEqual(700);
      expect(chat.left).toBeLessThanOrEqual(centered.left);
      expect(chat.width).toBeGreaterThanOrEqual(640);
      expect(frame!.x).toBeGreaterThanOrEqual(chat.left + chat.width + gap);
    }
  });

  it("folds the top-right card when a dragged preview crosses it", () => {
    const result = resolveChatCanvasLayout({
      container: { width: 1584, height: 988 },
      maxChatWidth: 736,
      composerHeight: 180,
      detailsCard: { left: 1260, right: 1572, bottom: 339 },
      preview: {
        ...player,
        width: 240,
        source: { width: 240, height: 365 },
        position: { x: 1260, y: 240 },
      },
    });
    expect(result.frame).toEqual({ x: 1260, y: 240, width: 240, height: 365 });
    expect(result.overlapsDetailsCard).toBe(true);
    expect(result.chat).toEqual({ left: 424, width: 736, insetStart: 0, insetEnd: 0 });
  });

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
  it.each([
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
    { width: 1024, height: 768 },
  ])("lets a $width×$height device shrink below 240 pixels wide", (device) => {
    const requestedWidth = device.width > device.height ? 210 : 140;
    expect(
      resizePreviewMiniPlayer({
        start: { x: 12, y: 12, width: 240, height: (240 * device.height) / device.width },
        direction: "east",
        delta: { x: requestedWidth - 240, y: 0 },
        source: device,
        container,
      }),
    ).toMatchObject({
      width: requestedWidth,
      height: Math.round((requestedWidth * device.height) / device.width),
    });
  });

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
  const pointer = { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 500, clientY: 300 };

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
