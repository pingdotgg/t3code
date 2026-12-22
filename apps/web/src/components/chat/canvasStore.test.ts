import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  createChatCanvasStore,
  resolveCardLaneAnchor,
  resolveChatCanvasModel,
  type ChatCanvasMeasurements,
} from "./canvasStore";

const threadRef = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
};
const measurements = (width: number, height = 900): ChatCanvasMeasurements => ({
  width,
  height,
  padding: 48,
  maxChatWidth: 768,
  maxHtmlPreviewWidth: 768,
  minChatWidth: 640,
  detailsCardWidth: 280,
  composerHeight: 180,
  timelineGutter: 0,
  findBar: null,
});

describe("chat canvas model", () => {
  it("shows the details card inline only where the canvas fits it beside the chat", () => {
    const resolve = (width: number, narrowestWidth = width) =>
      resolveChatCanvasModel({
        measurements: { ...measurements(width), narrowestWidth },
        detailsCardMeasurement: null,
        threadRef,
        preview: null,
        detailsCardInlineOpen: true,
      }).detailsCardMode;
    expect(resolve(1400)).toBe("inline");
    expect(resolve(900)).toBe("popover");
    expect(resolve(1400, 900)).toBe("popover");
  });

  it("puts usage left of the chat only where it covers nothing", () => {
    const resolve = (overrides: Partial<ChatCanvasMeasurements>, previewX?: number) => {
      const model = resolveChatCanvasModel({
        measurements: { ...measurements(1664), maxChatWidth: 736, ...overrides },
        detailsCardMeasurement: null,
        threadRef,
        preview:
          previewX === undefined
            ? null
            : {
                key: "browser:one",
                width: 320,
                position: { x: previewX, y: 500 },
                source: { width: 1600, height: 1000 },
              },
        detailsCardInlineOpen: true,
      });
      const card = model.usageCardPlacement;
      if (card) {
        const right = card.left + card.width;
        expect(right).toBeLessThan(model.layout.chat.left);
        expect(right).toBeLessThan(model.layout.htmlPreview.left);
      }
      return card !== null;
    };
    expect(resolve({})).toBe(true);
    expect(resolve({ width: 1500 })).toBe(false);
    // A panel sliding in has not narrowed the canvas yet, but will.
    expect(resolve({ narrowestWidth: 1100 })).toBe(false);
    expect(resolve({ maxChatWidth: 1152 })).toBe(false);
    expect(resolve({ maxHtmlPreviewWidth: 1152 })).toBe(false);
    expect(resolve({}, 12)).toBe(false);
  });

  it("gives a closed card the presentation it opens in beside a dragged preview", () => {
    const resolve = (detailsCardInlineOpen: boolean, fullContentHeight: number | null = 400) =>
      resolveChatCanvasModel({
        measurements: measurements(1100, 300),
        detailsCardMeasurement:
          fullContentHeight === null ? null : { threadRef, width: 280, fullContentHeight },
        threadRef,
        preview: {
          key: "browser:one",
          width: 320,
          position: { x: 760, y: 150 },
          source: { width: 1600, height: 1000 },
        },
        detailsCardInlineOpen,
      });
    const closed = resolve(false);
    expect(resolve(true).detailsCardMode).toBe("popover");
    expect(closed.detailsCardMode).toBe("popover");
    // A card that has never measured is assumed to fill its column until it does.
    expect(resolve(false, null).detailsCardMode).toBe("popover");
    // A closed card still leaves the chat lane and the preview where they were.
    expect(closed.layout).toEqual(resolve(false, 0).layout);
  });

  describe("while a panel transition hides the open card", () => {
    // Comfortable chat width; the card fits beside the chat from 1012 px.
    const settled = (width: number, maxChatWidth = 736): ChatCanvasMeasurements => ({
      ...measurements(width),
      maxChatWidth,
      maxHtmlPreviewWidth: 1152,
    });
    const transitioning = (
      previous: ChatCanvasMeasurements,
      endWidth: number,
      width = previous.width,
    ): ChatCanvasMeasurements => ({
      ...previous,
      width,
      narrowestWidth: Math.min(previous.narrowestWidth ?? previous.width, endWidth),
      transition: { from: resolveCardLaneAnchor(previous), endWidth },
    });
    const resolve = (canvas: ChatCanvasMeasurements) => {
      const model = resolveChatCanvasModel({
        measurements: canvas,
        detailsCardMeasurement: null,
        threadRef,
        preview: null,
        detailsCardInlineOpen: true,
      });
      // The inset the browser computes from the live width, here the measured one.
      const liveInsetEnd: number = new Function(
        "max",
        "min",
        "clamp",
        `return ${model.chatLaneInsetEnd.replaceAll("100%", String(canvas.width)).replaceAll("px", "")}`,
      )(Math.max, Math.min, (low: number, value: number, high: number) =>
        Math.min(high, Math.max(low, value)),
      );
      return { chat: model.layout.chat, htmlPreview: model.layout.htmlPreview, liveInsetEnd };
    };

    it("matches the settled layout at both ends and lays out for the live width between", () => {
      for (const maxChatWidth of [736, 1152]) {
        for (const [from, to] of [
          [1100, 996],
          [996, 1100],
          [1116, 576],
          [576, 1116],
          [1450, 910],
          [1116, 860],
          [944, 1200],
        ] as const) {
          const start = settled(from, maxChatWidth);
          for (const end of [from, to]) {
            const { chat, htmlPreview } = resolve(settled(end, maxChatWidth));
            expect(resolve(transitioning(start, to, end))).toMatchObject({ chat, htmlPreview });
          }
          const low = Math.min(from, to);
          const frames = Array.from(
            { length: Math.floor(Math.abs(to - from) / 4) + 1 },
            (_, step) => resolve(transitioning(start, to, low + step * 4)),
          );
          for (const frame of frames) {
            expect(frame.liveInsetEnd).toBeCloseTo(frame.chat.insetEnd, 6);
          }
          // Neither the chat nor a wider HTML preview doubles back on the way.
          for (const value of [
            (frame: (typeof frames)[number]) => frame.chat.left,
            (frame: (typeof frames)[number]) => frame.chat.width,
            (frame: (typeof frames)[number]) => frame.htmlPreview.width,
          ]) {
            const steps = frames
              .slice(1)
              .map((frame, index) => value(frame) - value(frames[index]!));
            expect(
              steps.every((step) => step >= -1e-6) || steps.every((step) => step <= 1e-6),
              `${maxChatWidth} px chat, ${from} to ${to}`,
            ).toBe(true);
          }
        }
      }
    });

    it("keeps the chat still while the panel slides past it", () => {
      const opening = transitioning(settled(1116), 576, 936);
      expect(resolve(opening).chat).toEqual({ left: 56, width: 736, insetStart: 0, insetEnd: 88 });
    });

    it("carries on from the interrupted frame when a transition is replaced", () => {
      for (const [from, to, interruptedAt] of [
        [1116, 576, 936],
        [576, 1116, 936],
        [1100, 996, 1040],
        [996, 1100, 1040],
      ] as const) {
        const interrupted = transitioning(settled(from), to, interruptedAt);
        const reversed = transitioning(interrupted, from);
        expect(resolve(reversed)).toEqual(resolve(interrupted));
        expect(resolve({ ...reversed, width: from })).toMatchObject({
          chat: resolve(settled(from)).chat,
        });
      }
    });
  });

  it("keeps state identity when a measurement repeats", () => {
    const store = createChatCanvasStore();
    store.getState().setMeasurements(measurements(1400), false);
    const before = store.getState();
    store.getState().setMeasurements(measurements(1400), false);
    store.getState().measureDetailsCard({ threadRef, width: 280, fullContentHeight: 300 });
    const measured = store.getState();
    store.getState().measureDetailsCard({ threadRef, width: 280, fullContentHeight: 300 });
    expect(measured.measurements).toBe(before.measurements);
    expect(store.getState()).toBe(measured);
    store.getState().setMeasurements({ ...measurements(1400), narrowestWidth: 900 }, false);
    expect(store.getState().measurements.narrowestWidth).toBe(900);
    expect(store.getState()).not.toBe(measured);
  });
});
