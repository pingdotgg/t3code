import { describe, expect, it, vi } from "vite-plus/test";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import {
  measuredEndOffset,
  resolveTimelineOpeningTarget,
  settleListScroll,
} from "./useTimelinePositionRestore";

describe("settleListScroll", () => {
  it("hands off when a streaming reply keeps moving the end", async () => {
    vi.useFakeTimers();
    // The node test environment has no animation frames; fake ones run on the fake clock.
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(0), 16),
    );
    // Every correction lands, then the reply grows before the next frame.
    const element = { scrollTop: 0, scrollHeight: 5_000, clientHeight: 800 };
    const list = {
      getScrollableNode: () => element as unknown as HTMLElement,
      scrollToOffset: async ({ offset }: { offset: number }) => {
        element.scrollTop = offset;
        element.scrollHeight += 40;
      },
    };

    let settled = false;
    void settleListScroll(list, measuredEndOffset, () => false).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    vi.unstubAllGlobals();

    expect(settled).toBe(true);
  });
});

describe("resolveTimelineOpeningTarget", () => {
  it("opens at the user's own last message, not a later one another agent sent", () => {
    const messageRow = (id: string, message: object) =>
      ({ kind: "message", id, message: { id, text: id, ...message } }) as MessagesTimelineRow;
    const rows = [
      messageRow("own", { role: "user", createdBy: "user", creationSource: "web" }),
      messageRow("own-reply", { role: "assistant" }),
      messageRow("from-agent", { role: "user", createdBy: "agent", creationSource: "mcp" }),
      messageRow("agent-reply", { role: "assistant" }),
    ];

    expect(resolveTimelineOpeningTarget(rows, undefined, true)?.rowId).toBe("own");
  });
});
