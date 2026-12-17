import { describe, expect, it } from "vite-plus/test";
import { resolveStopShortcut, STOP_DOUBLE_PRESS_MS } from "./stopShortcut.logic";

describe("resolveStopShortcut", () => {
  const sent = { threadKey: "env:thread", at: 1_000 };

  it("stops and sends the queue only when messages are queued", () => {
    for (const hasQueuedMessages of [false, true]) {
      expect(
        resolveStopShortcut({ threadKey: "env:thread", now: 0, hasQueuedMessages, previous: null }),
      ).toBe(hasQueuedMessages ? "stop-and-send-queue" : "stop");
    }
  });

  it("holds the queue on a second press within the window, on the same thread", () => {
    const press = (threadKey: string, delay: number) =>
      resolveStopShortcut({
        threadKey,
        now: sent.at + delay,
        hasQueuedMessages: true,
        previous: sent,
      });
    expect(press("env:thread", STOP_DOUBLE_PRESS_MS)).toBe("hold-queue");
    expect(press("env:thread", STOP_DOUBLE_PRESS_MS + 1)).toBe("stop-and-send-queue");
    expect(press("env:other", 10)).toBe("stop-and-send-queue");
  });
});
