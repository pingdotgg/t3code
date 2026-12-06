import { MessageId } from "@t3tools/contracts";
import type { LatestResponseStart } from "@t3tools/client-runtime/work-log/thread-feed";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  resolveThreadFeedReflowAnchor,
  resolveThreadFeedSubmissionAnchor,
  shouldShowResponseStartJump,
} from "./thread-feed-scroll-position";
import {
  createResponseStartLookupDriver,
  finishThreadMessageJump,
  pendingThreadMessageJump,
  requestThreadMessageJump,
  RESPONSE_START_HISTORY_LOAD_LIMIT,
  subscribeThreadMessageJump,
} from "./threadMessageJump";

describe("resolveThreadFeedSubmissionAnchor", () => {
  it("anchors the first user message in a thread", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "first-message",
        hasStartedTurn: false,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBe("first-message");
  });

  // regression: #7897 stop pushing follow-up messages to the top
  it("does not anchor a thread that has already started a turn", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "second-message",
        hasStartedTurn: true,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBeNull();
  });
});

describe("resolveThreadFeedReflowAnchor", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const positions = [0, 100, 2100];
  const sizes = [100, 2000, 50];
  const state = {
    start: 0,
    end: 2,
    positionAtIndex: (index: number) => positions[index]!,
    sizeAtIndex: (index: number) => sizes[index]!,
  };

  // regression: #45206 width changes anchor the passage under the reading line, not a row's top
  it("anchors the reading line's place inside a long row whose top is off screen", () => {
    expect(resolveThreadFeedReflowAnchor(rows, state, 1600)).toEqual({
      key: "b",
      ratio: 0.75,
      size: 2000,
    });
  });

  it("finds no anchor when the reading line is past the visible rows", () => {
    expect(resolveThreadFeedReflowAnchor(rows, state, 2150)).toBeUndefined();
  });
});

describe("shouldShowResponseStartJump", () => {
  it("hides when a short response fits on screen and shows when folded or scrolled above header", () => {
    expect(
      shouldShowResponseStartJump({
        rowIndex: 1,
        rowPosition: 40,
        scroll: -116,
        scrollLength: 874,
        contentLength: 758,
        headerSize: 0,
        paddingTop: 12,
        topInset: 116,
        isAtStart: true,
        isAtEnd: true,
      }),
    ).toBe(false);

    // Collapsed inside a run fold (missing from presentedFeed).
    expect(
      shouldShowResponseStartJump({
        rowIndex: -1,
        rowPosition: undefined,
        scroll: -116,
        scrollLength: 874,
        contentLength: 758,
        headerSize: 0,
        paddingTop: 12,
        topInset: 116,
        isAtStart: true,
        isAtEnd: true,
      }),
    ).toBe(true);

    // Long response at bottom: top is far above visibleTop (520.5 + 116 = 636.5).
    expect(
      shouldShowResponseStartJump({
        rowIndex: 1,
        rowPosition: 40,
        scroll: 520.5,
        scrollLength: 874,
        contentLength: 1394.5,
        headerSize: 0,
        paddingTop: 12,
        topInset: 116,
        isAtStart: false,
        isAtEnd: true,
      }),
    ).toBe(true);

    // Right after landing at response start (rowTop 52 === visibleTop 52).
    expect(
      shouldShowResponseStartJump({
        rowIndex: 1,
        rowPosition: 40,
        scroll: -64,
        scrollLength: 874,
        contentLength: 1394.5,
        headerSize: 0,
        paddingTop: 12,
        topInset: 116,
        isAtStart: false,
        isAtEnd: false,
      }),
    ).toBe(false);

    // Scrolled into older turns above the latest response: don't point up when target is below.
    expect(
      shouldShowResponseStartJump({
        rowIndex: 10,
        rowPosition: 2000,
        scroll: 100,
        scrollLength: 874,
        contentLength: 3000,
        headerSize: 0,
        paddingTop: 12,
        topInset: 116,
        isAtStart: false,
        isAtEnd: false,
      }),
    ).toBe(false);

    // Android non-native inset: headerSize includes topContentInset; row clipped behind top bar shows button.
    expect(
      shouldShowResponseStartJump({
        rowIndex: 1,
        rowPosition: 0,
        scroll: 30,
        scrollLength: 800,
        contentLength: 1400,
        headerSize: 96,
        paddingTop: 12,
        topInset: 96,
        isAtStart: false,
        isAtEnd: false,
      }),
    ).toBe(true);
  });
});

describe("threadMessageJump and response-start lookup", () => {
  const threadKey = "env-1:thread-1";

  afterEach(() => {
    finishThreadMessageJump(threadKey);
    vi.useRealTimers();
  });

  it("clears only the matching jump token so sends preserve newer jumps", () => {
    const firstToken = requestThreadMessageJump(threadKey, MessageId.make("msg-old"));
    const secondToken = requestThreadMessageJump(threadKey, MessageId.make("msg-new"));
    expect(secondToken).toBeGreaterThan(firstToken);

    finishThreadMessageJump(threadKey, firstToken);
    expect(pendingThreadMessageJump(threadKey)?.messageId).toBe(MessageId.make("msg-new"));

    finishThreadMessageJump(threadKey, secondToken);
    expect(pendingThreadMessageJump(threadKey)).toBeNull();
  });

  it("cancels an in-flight response-start lookup when a newer palette jump arrives", async () => {
    let aborted = false;
    let resolveLoad!: (outcome: "loaded") => void;
    const driver = createResponseStartLookupDriver(threadKey);
    driver.start({
      isHistoryLoading: () => false,
      subscribeHistoryLoading: () => () => {},
      resolve: () => ({
        kind: "load-history",
        gapSeamItemId: null,
        fallbackMessageId: MessageId.make("msg-fallback"),
      }),
      loadHistory: (_gap, signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise((resolve) => {
          resolveLoad = resolve;
        });
      },
    });
    expect(driver.getState().phase).toBe("loading-history");

    requestThreadMessageJump(threadKey, MessageId.make("msg-palette"));
    expect(aborted).toBe(true);
    expect(driver.getState()).toMatchObject({ phase: "cancelled", reason: "superseded" });

    resolveLoad("loaded");
    await Promise.resolve();
    expect(pendingThreadMessageJump(threadKey)?.messageId).toBe(MessageId.make("msg-palette"));
  });

  it("waits for an active history load to settle before resolving and jumping", () => {
    let historyLoading = true;
    const settledListeners = new Set<() => void>();
    let resolved: LatestResponseStart = {
      kind: "load-history",
      gapSeamItemId: null,
      fallbackMessageId: MessageId.make("msg-late"),
    };
    const driver = createResponseStartLookupDriver(threadKey);
    driver.start({
      isHistoryLoading: () => historyLoading,
      subscribeHistoryLoading: (listener) => {
        settledListeners.add(listener);
        return () => {
          settledListeners.delete(listener);
        };
      },
      resolve: () => resolved,
      loadHistory: async () => "loaded",
    });

    expect(driver.getState().phase).toBe("waiting-active-history");
    expect(pendingThreadMessageJump(threadKey)).toBeNull();

    historyLoading = false;
    resolved = { kind: "ready", messageId: MessageId.make("msg-start") };
    for (const listener of settledListeners) listener();

    expect(driver.getState()).toMatchObject({
      phase: "landed",
      messageId: MessageId.make("msg-start"),
    });
    expect(pendingThreadMessageJump(threadKey)?.messageId).toBe(MessageId.make("msg-start"));
  });

  it("times out cleanly if an active history load never settles", () => {
    vi.useFakeTimers();
    const driver = createResponseStartLookupDriver(threadKey);
    driver.start({
      isHistoryLoading: () => true,
      subscribeHistoryLoading: () => () => {},
      resolve: () => ({
        kind: "load-history",
        gapSeamItemId: null,
        fallbackMessageId: MessageId.make("msg-fallback"),
      }),
      loadHistory: async () => "loaded",
      activeWaitTimeoutMs: 500,
    });

    vi.advanceTimersByTime(500);
    expect(driver.getState()).toMatchObject({ phase: "failed", reason: "timeout" });
    expect(pendingThreadMessageJump(threadKey)).toBeNull();
  });

  it("falls back to the earliest loaded assistant message when the load bound is reached", async () => {
    let loadCalls = 0;
    const driver = createResponseStartLookupDriver(threadKey);
    const jumped = new Promise<void>((resolve) => {
      const stop = subscribeThreadMessageJump(() => {
        stop();
        resolve();
      });
    });
    driver.start({
      isHistoryLoading: () => false,
      subscribeHistoryLoading: () => () => {},
      resolve: () => ({
        kind: "load-history",
        gapSeamItemId: null,
        fallbackMessageId: MessageId.make("msg-earliest-loaded"),
      }),
      loadHistory: async () => {
        loadCalls += 1;
        return "loaded";
      },
    });

    await jumped;
    expect(loadCalls).toBe(RESPONSE_START_HISTORY_LOAD_LIMIT);
    expect(driver.getState()).toMatchObject({
      phase: "landed",
      messageId: MessageId.make("msg-earliest-loaded"),
    });
    expect(pendingThreadMessageJump(threadKey)?.messageId).toBe(
      MessageId.make("msg-earliest-loaded"),
    );
  });

  it("cancels only the captured pre-send attempt without cancelling a newer attempt", () => {
    const driver = createResponseStartLookupDriver(threadKey);
    driver.start({
      isHistoryLoading: () => true,
      subscribeHistoryLoading: () => () => {},
      resolve: () => ({ kind: "load-history", gapSeamItemId: null, fallbackMessageId: null }),
      loadHistory: async () => "loaded",
    });
    const firstAttemptId = driver.activeAttemptId();
    expect(firstAttemptId).not.toBeNull();

    driver.cancel("send", firstAttemptId!);
    expect(driver.getState()).toMatchObject({ phase: "cancelled", reason: "send" });

    driver.start({
      isHistoryLoading: () => true,
      subscribeHistoryLoading: () => () => {},
      resolve: () => ({ kind: "load-history", gapSeamItemId: null, fallbackMessageId: null }),
      loadHistory: async () => "loaded",
    });
    // Re-cancelling the old attempt id must leave the newer attempt active.
    driver.cancel("send", firstAttemptId!);
    expect(driver.getState().phase).toBe("waiting-active-history");

    driver.cancel("unmount");
    expect(driver.getState()).toMatchObject({ phase: "cancelled", reason: "unmount" });
  });

  it("cancels an in-flight response-start lookup on manual scroll drag", async () => {
    let aborted = false;
    let resolveLoad!: (outcome: "loaded") => void;
    const driver = createResponseStartLookupDriver(threadKey);
    driver.start({
      isHistoryLoading: () => false,
      subscribeHistoryLoading: () => () => {},
      resolve: () => ({
        kind: "load-history",
        gapSeamItemId: null,
        fallbackMessageId: MessageId.make("msg-fallback"),
      }),
      loadHistory: (_gap, signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise((resolve) => {
          resolveLoad = resolve;
        });
      },
    });
    expect(driver.getState().phase).toBe("loading-history");

    driver.cancel("user-scroll");
    expect(aborted).toBe(true);
    expect(driver.getState()).toMatchObject({ phase: "cancelled", reason: "user-scroll" });

    resolveLoad("loaded");
    await Promise.resolve();
    expect(pendingThreadMessageJump(threadKey)).toBeNull();

    let historyLoading = true;
    let loadCalls = 0;
    const settledListeners = new Set<() => void>();
    driver.start({
      isHistoryLoading: () => historyLoading,
      subscribeHistoryLoading: (listener) => {
        settledListeners.add(listener);
        return () => {
          settledListeners.delete(listener);
        };
      },
      resolve: () => ({
        kind: "load-history",
        gapSeamItemId: null,
        fallbackMessageId: MessageId.make("msg-late"),
      }),
      loadHistory: async () => {
        loadCalls += 1;
        return "loaded";
      },
    });
    expect(driver.getState().phase).toBe("waiting-active-history");

    driver.cancel("user-scroll");
    expect(driver.getState()).toMatchObject({ phase: "cancelled", reason: "user-scroll" });
    expect(settledListeners.size).toBe(0);

    historyLoading = false;
    for (const listener of settledListeners) listener();
    expect(loadCalls).toBe(0);
    expect(pendingThreadMessageJump(threadKey)).toBeNull();
  });
});
