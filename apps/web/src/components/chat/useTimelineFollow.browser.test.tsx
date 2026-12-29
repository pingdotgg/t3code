import type { LegendListRef } from "@legendapp/list/react";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { updateClientSettings } from "../../hooks/useSettings";
import { render } from "../../../test/render";
import { rememberTimelinePosition } from "./timelineScrollAnchoring";
import { useTimelineFollow } from "./useTimelineFollow";

function Harness(props: {
  readonly threadKey: string;
  readonly scrollToEndSpy: ReturnType<typeof vi.fn>;
  readonly onReady: (api: {
    readonly anchorNewTurn: ReturnType<typeof useTimelineFollow>["anchorNewTurn"];
    readonly scrollToEnd: ReturnType<typeof useTimelineFollow>["scrollToEnd"];
    readonly readState: () => {
      readonly anchorMessageId: MessageId | null;
      readonly liveFollow: boolean;
      readonly showScrollToBottom: boolean;
    };
  }) => void;
}) {
  const listRef = useRef<LegendListRef | null>({
    scrollToEnd: props.scrollToEndSpy,
    getScrollableNode: () => null,
    getState: () => ({
      contentLength: 2000,
      scrollLength: 600,
      scroll: 200,
      isAtEnd: false,
      data: [],
    }),
  } as unknown as LegendListRef);
  const [anchor, setAnchor] = useState<{
    readonly threadKey: string | null;
    readonly messageId: MessageId | null;
  }>({ threadKey: null, messageId: null });
  const follow = useTimelineFollow({
    legendListRef: listRef,
    composerTimelineInset: 0,
    routeThreadKey: props.threadKey,
    activeThreadKey: props.threadKey,
    isServerThread: true,
    detailLoaded: true,
    conversationRows: [],
    workRows: [],
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: [],
    timelineAnchorMessageId: anchor.messageId,
    setTimelineAnchor: setAnchor,
  });
  props.onReady({
    anchorNewTurn: follow.anchorNewTurn,
    scrollToEnd: follow.scrollToEnd,
    readState: () => ({
      anchorMessageId: anchor.messageId,
      liveFollow: follow.timelineLiveFollowEnabled,
      showScrollToBottom: follow.showScrollToBottom,
    }),
  });
  return (
    <div
      data-live-follow={String(follow.timelineLiveFollowEnabled)}
      data-show-pill={String(follow.showScrollToBottom)}
      data-anchor={anchor.messageId ?? ""}
    />
  );
}

describe("useTimelineFollow scrollToBottomOnSend", () => {
  it("keeps scroll position and pill visible on send/resume when disabled and scrolled up", async () => {
    await updateClientSettings({ scrollToBottomOnSend: false });
    await using _restore = {
      async [Symbol.asyncDispose]() {
        await updateClientSettings({ scrollToBottomOnSend: true });
      },
    };
    const threadKey = "test:scrolled-up-disabled";
    rememberTimelinePosition(
      threadKey,
      { atEnd: false, scrollOffset: 200, rowId: "row-1", offsetWithinRow: 0 },
      false,
    );
    const scrollToEndSpy = vi.fn();
    let api!: Parameters<Parameters<typeof Harness>[0]["onReady"]>[0];

    await render(
      <Harness
        threadKey={threadKey}
        scrollToEndSpy={scrollToEndSpy}
        onReady={(next) => {
          api = next;
        }}
      />,
    );

    expect(api.readState()).toEqual({
      anchorMessageId: null,
      liveFollow: false,
      showScrollToBottom: true,
    });

    api.anchorNewTurn(threadKey, MessageId.make("msg-1"));
    api.scrollToEnd(false, { respectScrollToBottomOnSend: true });
    await vi.waitFor(() => {
      expect(api.readState()).toEqual({
        anchorMessageId: null,
        liveFollow: false,
        showScrollToBottom: true,
      });
    });
    expect(scrollToEndSpy).not.toHaveBeenCalled();

    // Explicit ScrollToEndButton click still scrolls and re-arms follow.
    api.scrollToEnd(true);
    await vi.waitFor(() => {
      expect(api.readState()).toEqual({
        anchorMessageId: null,
        liveFollow: true,
        showScrollToBottom: false,
      });
      expect(scrollToEndSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("anchors and re-arms follow when enabled even if scrolled up", async () => {
    await updateClientSettings({ scrollToBottomOnSend: true });
    const threadKey = "test:scrolled-up-enabled";
    rememberTimelinePosition(
      threadKey,
      { atEnd: false, scrollOffset: 200, rowId: "row-1", offsetWithinRow: 0 },
      false,
    );
    const scrollToEndSpy = vi.fn();
    let api!: Parameters<Parameters<typeof Harness>[0]["onReady"]>[0];

    await render(
      <Harness
        threadKey={threadKey}
        scrollToEndSpy={scrollToEndSpy}
        onReady={(next) => {
          api = next;
        }}
      />,
    );

    const msgId = MessageId.make("msg-2");
    api.anchorNewTurn(threadKey, msgId);
    await vi.waitFor(() => {
      expect(api.readState()).toEqual({
        anchorMessageId: msgId,
        liveFollow: true,
        showScrollToBottom: false,
      });
    });
  });

  it("still anchors new turns when disabled if already following at the bottom", async () => {
    await updateClientSettings({ scrollToBottomOnSend: false });
    await using _restore = {
      async [Symbol.asyncDispose]() {
        await updateClientSettings({ scrollToBottomOnSend: true });
      },
    };
    const threadKey = "test:at-bottom-disabled";
    rememberTimelinePosition(
      threadKey,
      { atEnd: true, scrollOffset: 0, rowId: "row-1", offsetWithinRow: 0 },
      true,
    );
    const scrollToEndSpy = vi.fn();
    let api!: Parameters<Parameters<typeof Harness>[0]["onReady"]>[0];

    await render(
      <Harness
        threadKey={threadKey}
        scrollToEndSpy={scrollToEndSpy}
        onReady={(next) => {
          api = next;
        }}
      />,
    );

    const msgId = MessageId.make("msg-3");
    api.anchorNewTurn(threadKey, msgId);
    await vi.waitFor(() => {
      expect(api.readState()).toEqual({
        anchorMessageId: msgId,
        liveFollow: true,
        showScrollToBottom: false,
      });
    });
  });
});
