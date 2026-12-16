import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  createChatCanvasStore,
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

  it("keeps the chat at its settled width while a panel transition hides the open card", () => {
    const resolve = (
      width: number,
      narrowestWidth: number,
      widestWidth: number,
      widestEndpointWidth = widestWidth,
    ) =>
      resolveChatCanvasModel({
        measurements: {
          ...measurements(width),
          maxChatWidth: 736,
          narrowestWidth,
          widestWidth,
          widestEndpointWidth,
        },
        detailsCardMeasurement: null,
        threadRef,
        preview: null,
        detailsCardInlineOpen: true,
      }).layout.chat;
    const settled = resolve(1100, 1100, 1100);
    const midTransition = resolve(1040, 800, 1100);
    expect(midTransition.width).toBe(settled.width);
    // Panels moving in opposite directions never reach their combined widest width; the card
    // stays a popover at both real ends, so it reserves no room on the way.
    expect(resolve(804, 444, 1060, 804).width).toBe(resolve(804, 804, 804).width);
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
