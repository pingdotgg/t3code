import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  chatCanvasDrawnKey,
  createChatCanvasStore,
  resolveChatCanvasModel,
  type ChatCanvasMeasurements,
} from "./canvasStore";
import { type ChatCanvasPreview } from "./chatCanvasLayout";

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
  detailsCardWidth: 272,
  composerHeight: 180,
  timelineGutter: 0,
  findBar: null,
});

const preview: ChatCanvasPreview = {
  key: "browser:one",
  width: 320,
  position: null,
  source: { width: 1600, height: 1000 },
};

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
          fullContentHeight === null ? null : { threadRef, width: 272, fullContentHeight },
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

  it("redraws on a width change only when it moves the lane, the card or the player", () => {
    const key = (width: number, inline: boolean, shown: ChatCanvasPreview | null = null) =>
      chatCanvasDrawnKey(
        resolveChatCanvasModel({
          measurements: measurements(width),
          detailsCardMeasurement: { threadRef, width: 272, fullContentHeight: 400 },
          threadRef,
          preview: shown,
          detailsCardInlineOpen: inline,
        }),
      );
    expect(key(700, false)).toBe(key(701, false));
    expect(key(1400, true)).toBe(key(1401, true));
    expect(key(1140, true)).not.toBe(key(1141, true));
    expect(key(900, true)).not.toBe(key(1400, true));
    expect(key(1000, false, preview)).not.toBe(key(1001, false, preview));
  });
});
