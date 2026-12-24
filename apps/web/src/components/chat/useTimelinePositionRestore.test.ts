import { CHAT_LIST_ANCHOR_OFFSET } from "@t3tools/shared/chatList";
import { describe, expect, it, vi } from "vite-plus/test";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import {
  lastUserMessageRowIndex,
  measuredEndOffset,
  resolveTimelineOpeningTarget,
  settleListScroll,
} from "./useTimelinePositionRestore";

function messageRow(
  id: string,
  role: "user" | "assistant",
  extra: {
    readonly createdBy?: "user" | "agent" | "system";
    readonly creationSource?: "mcp" | "server";
  } = {},
): MessagesTimelineRow {
  return {
    kind: "message",
    id,
    createdAt: "2026-12-24T00:00:00.000Z",
    message: { id, role, text: id, ...extra },
  } as unknown as MessagesTimelineRow;
}

describe("lastUserMessageRowIndex", () => {
  it("skips messages other agents sent in the user role", () => {
    const rows = [
      messageRow("first", "user", { createdBy: "user" }),
      messageRow("reply", "assistant"),
      messageRow("agent", "user", { createdBy: "agent", creationSource: "mcp" }),
      messageRow("server", "user", { createdBy: "agent", creationSource: "server" }),
    ];
    expect(lastUserMessageRowIndex(rows)).toBe(0);
    expect(resolveTimelineOpeningTarget(rows, undefined, true)).toEqual({
      index: 0,
      rowId: "first",
      offsetWithinRow: -CHAT_LIST_ANCHOR_OFFSET,
    });
  });
});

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
