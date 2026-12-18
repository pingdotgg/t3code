import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  ArrowDownIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileIcon,
  ImageIcon,
  RotateCwIcon,
} from "lucide-react";
import {
  type RefObject,
  type WheelEvent as ReactWheelEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  computeFloatingBotFeedFade,
  floatingBotFeedMaskProperties,
  type FloatingBotFeedFade,
} from "../../lib/floatingBotSpring";
import { observeResize } from "../../lib/observeResize";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { botWorkspaceRootAtom } from "../../state/bot";
import {
  useAssistantMessageText,
  useQuietThreadProjection,
  useThreadHistory,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { BotEmotionDotButton, BotEmotionInspector } from "../chat/BotEmotionDot";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  computePreservedUpwardScrollTop,
  deriveFloatingBotBubbles,
  FLOATING_BOT_INFINITE_SCROLL_THRESHOLD_PX,
  shouldAutoLoadEarlierFloatingBotHistory,
  type FloatingBotBubble,
  type FloatingBotOptimisticMessage,
} from "./floatingBotTimeline";

// Below this the jump pill would stick out of the feed, over the header.
const JUMP_LATEST_MIN_FEED_HEIGHT_PX = 48;

interface ScrollAnchorSnapshot {
  readonly bubbleId: string;
  readonly offsetTop: number;
  readonly scrollHeight: number;
  readonly scrollTop: number;
}

function captureTopVisibleBubbleAnchor(scroller: HTMLDivElement): ScrollAnchorSnapshot | null {
  const scrollerRect = scroller.getBoundingClientRect();
  const nodes = scroller.querySelectorAll<HTMLElement>("[data-floating-bubble-id]");
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom > scrollerRect.top + 1) {
      const bubbleId = node.getAttribute("data-floating-bubble-id");
      if (bubbleId) {
        return {
          bubbleId,
          offsetTop: rect.top - scrollerRect.top,
          scrollHeight: scroller.scrollHeight,
          scrollTop: scroller.scrollTop,
        };
      }
    }
  }
  return null;
}

function findBubbleElement(scroller: HTMLDivElement, bubbleId: string): HTMLElement | null {
  const nodes = scroller.querySelectorAll<HTMLElement>("[data-floating-bubble-id]");
  for (const node of nodes) {
    if (node.getAttribute("data-floating-bubble-id") === bubbleId) return node;
  }
  return null;
}

export function FloatingBotFeed({
  threadRef,
  open,
  desktopPanel,
  optimisticMessages,
  onPruneOptimisticMessages,
  onOpenMain,
  fadeRef,
  onGeometryChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly open: boolean;
  readonly desktopPanel: boolean;
  readonly optimisticMessages: ReadonlyArray<FloatingBotOptimisticMessage>;
  readonly onPruneOptimisticMessages: (messageIds: ReadonlyArray<string>) => void;
  readonly onOpenMain: () => void;
  /** The fade the feed currently shows, for the host to mirror onto the native glass. */
  readonly fadeRef: RefObject<FloatingBotFeedFade>;
  readonly onGeometryChange: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const visibleTurnItems = useTimelineVisibleTurnItems(threadRef);
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const threadHistory = useThreadHistory(threadRef);
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(threadRef.environmentId));
  const loadEarlierHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier floating bot history",
    reportFailure: false,
  });

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const jumpingToLatestRef = useRef(false);
  const prependActiveRef = useRef(false);
  const prependAnchorRef = useRef<ScrollAnchorSnapshot | null>(null);
  const loadingInFlightRef = useRef(false);
  const previousLoadingRef = useRef(false);
  const lastLoadBubbleCountRef = useRef(0);
  const lastLoadFirstIdRef = useRef<string | null>(null);
  const appliedFadeKeyRef = useRef("");
  const appliedScrollbarWidthRef = useRef(0);

  const [scrolledFromTop, setScrolledFromTop] = useState(false);
  const [showJumpLatest, setShowJumpLatest] = useState(false);

  const bubbles = deriveFloatingBotBubbles({
    visibleTurnItems,
    optimisticMessages,
    resolve: m,
  });
  const firstBubbleId = bubbles[0]?.id ?? null;
  const lastBubbleId = bubbles.at(-1)?.id ?? null;
  const feedLayoutKey = `${firstBubbleId ?? ""}|${lastBubbleId ?? ""}|${bubbles.length}|${threadHistory.loading ? "1" : "0"}`;
  const hasMoreHistory = threadHistory.hasMoreHistory;
  const historyGaps = threadHistory.gaps ?? [];
  const hasAnyEarlier = hasMoreHistory || historyGaps.length > 0;

  // Prune optimistic entries once their user_message commits into the projected timeline
  // OR once a queued run referencing that message finishes/cancels without entering visibleTurnItems.
  const settledOptimisticKey =
    optimisticMessages.length === 0
      ? ""
      : optimisticMessages
          .filter(
            (opt) =>
              visibleTurnItems.some(
                ({ item }) => item.type === "user_message" && item.messageId === opt.id,
              ) ||
              (projection?.runs.some(
                (run) =>
                  run.userMessageId === opt.id &&
                  (run.status === "cancelled" ||
                    run.status === "failed" ||
                    run.status === "interrupted" ||
                    run.status === "completed"),
              ) ??
                false),
          )
          .map((opt) => opt.id)
          .join("\u0000");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears committed or terminated optimistic user messages from host state
  useEffect(() => {
    if (settledOptimisticKey.length === 0) return;
    onPruneOptimisticMessages(settledOptimisticKey.split("\u0000"));
  }, [settledOptimisticKey, onPruneOptimisticMessages]);

  const updateScrollFlags = useStableCallback((scroller: HTMLDivElement) => {
    const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (distanceFromBottom <= 28) {
      jumpingToLatestRef.current = false;
      stickToBottomRef.current = true;
    } else if (!jumpingToLatestRef.current) {
      stickToBottomRef.current = false;
    }

    const viewportHeight = scroller.parentElement?.clientHeight ?? scroller.clientHeight;
    const nextJump =
      !jumpingToLatestRef.current &&
      distanceFromBottom > 72 &&
      scroller.scrollHeight - scroller.clientHeight > 60 &&
      viewportHeight >= JUMP_LATEST_MIN_FEED_HEIGHT_PX;
    setShowJumpLatest((current) => (current === nextJump ? current : nextJump));

    const scrollbarWidth = scroller.offsetWidth - scroller.clientWidth;
    if (scrollbarWidth !== appliedScrollbarWidthRef.current) {
      appliedScrollbarWidthRef.current = scrollbarWidth;
      scroller.style.setProperty("--floating-bot-feed-scrollbar", `${scrollbarWidth}px`);
    }

    const nextScrolled = scroller.scrollTop > 4;
    setScrolledFromTop((current) => (current === nextScrolled ? current : nextScrolled));

    const fade = computeFloatingBotFeedFade({ scrollTop: scroller.scrollTop, distanceFromBottom });
    const fadeKey = `${fade.top}:${fade.bottom}:${viewportHeight}`;
    if (appliedFadeKeyRef.current !== fadeKey) {
      appliedFadeKeyRef.current = fadeKey;
      fadeRef.current = fade;
      for (const [name, value] of floatingBotFeedMaskProperties(fade, viewportHeight)) {
        scroller.style.setProperty(name, value);
      }
    }
  });

  const triggerLoadEarlier = useStableCallback(
    (options?: { readonly ignoreError?: boolean; readonly allowAtBottom?: boolean }) => {
      const ignoreError = options?.ignoreError === true;
      const allowAtBottom = options?.allowAtBottom === true;
      const scroller = scrollRef.current;
      if (scroller === null || loadingInFlightRef.current || threadHistory.loading) return;
      if (!ignoreError && threadHistory.error !== null) return;
      if (!allowAtBottom && stickToBottomRef.current) return;

      const shouldLoadHistory = ignoreError
        ? hasMoreHistory
        : shouldAutoLoadEarlierFloatingBotHistory({
            scrollTop: scroller.scrollTop,
            hasMoreHistory,
            loading: threadHistory.loading,
            hasError: threadHistory.error !== null,
          });

      const firstGap = historyGaps[0];
      const shouldLoadGap =
        !shouldLoadHistory &&
        firstGap !== undefined &&
        (ignoreError || scroller.scrollTop <= FLOATING_BOT_INFINITE_SCROLL_THRESHOLD_PX);

      if (!shouldLoadHistory && !shouldLoadGap) return;

      if (allowAtBottom) {
        stickToBottomRef.current = false;
        jumpingToLatestRef.current = false;
      }
      prependActiveRef.current = true;
      prependAnchorRef.current = captureTopVisibleBubbleAnchor(scroller);
      lastLoadBubbleCountRef.current = bubbles.length;
      lastLoadFirstIdRef.current = firstBubbleId;
      loadingInFlightRef.current = true;

      const input = shouldLoadGap
        ? { threadId: threadRef.threadId, gapSeamItemId: firstGap.seamItemId }
        : { threadId: threadRef.threadId };

      void loadEarlierHistory({
        environmentId: threadRef.environmentId,
        input,
      }).finally(() => {
        loadingInFlightRef.current = false;
        // Release the prepend lock if the fetch produced a noop, error, or only hidden items.
        ownerWindow.requestAnimationFrame(() => {
          if (!loadingInFlightRef.current && prependActiveRef.current) {
            prependActiveRef.current = false;
            prependAnchorRef.current = null;
          }
        });
      });
    },
  );

  const reconcileFeedScroll = useStableCallback((isLoadingHistory: boolean) => {
    const scroller = scrollRef.current;
    if (scroller === null) return;

    if (prependActiveRef.current) {
      const anchor = prependAnchorRef.current;
      if (anchor !== null) {
        const anchorElement = findBubbleElement(scroller, anchor.bubbleId);
        if (anchorElement !== null) {
          const nextOffset =
            anchorElement.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
          const delta = nextOffset - anchor.offsetTop;
          if (Math.abs(delta) > 0.5) {
            scroller.scrollTop += delta;
          }
        } else {
          scroller.scrollTop = computePreservedUpwardScrollTop(
            anchor.scrollHeight,
            anchor.scrollTop,
            scroller.scrollHeight,
          );
        }
      }
      if (isLoadingHistory || loadingInFlightRef.current) {
        prependAnchorRef.current = captureTopVisibleBubbleAnchor(scroller);
      } else {
        prependActiveRef.current = false;
        prependAnchorRef.current = null;
      }
      updateScrollFlags(scroller);
      onGeometryChange();
      return;
    }

    if (stickToBottomRef.current) {
      scroller.scrollTop = scroller.scrollHeight;
    }
    updateScrollFlags(scroller);
    onGeometryChange();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- snaps to recent bubbles on open so the latest exchange is immediately visible
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!open || scroller === null) return;
    stickToBottomRef.current = true;
    jumpingToLatestRef.current = false;
    prependActiveRef.current = false;
    prependAnchorRef.current = null;
    scroller.scrollTop = scroller.scrollHeight;
    updateScrollFlags(scroller);
    onGeometryChange();
  }, [open, scrollRef, updateScrollFlags, onGeometryChange]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preserves reader anchor across head prepends, gap loads, and loading-pill layout shifts
  useLayoutEffect(() => {
    if (feedLayoutKey.length === 0) return;
    reconcileFeedScroll(threadHistory.loading);
  }, [feedLayoutKey, threadHistory.loading, reconcileFeedScroll]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- chains the next earlier history page when a completed load still leaves the reader inside the top threshold
  useEffect(() => {
    const wasLoading = previousLoadingRef.current;
    previousLoadingRef.current = threadHistory.loading;
    if (!wasLoading || threadHistory.loading || !open || !hasAnyEarlier) return;
    // The store has already transitioned loading -> false, so clear loadingInFlightRef ahead of .finally().
    loadingInFlightRef.current = false;
    if (threadHistory.error !== null || stickToBottomRef.current) return;
    const scroller = scrollRef.current;
    if (scroller === null || scroller.scrollTop > FLOATING_BOT_INFINITE_SCROLL_THRESHOLD_PX) return;
    const madeProgress =
      bubbles.length !== lastLoadBubbleCountRef.current ||
      firstBubbleId !== lastLoadFirstIdRef.current;
    if (madeProgress) {
      triggerLoadEarlier({ ignoreError: false, allowAtBottom: false });
    }
  }, [
    threadHistory.loading,
    threadHistory.error,
    open,
    hasAnyEarlier,
    bubbles.length,
    firstBubbleId,
    scrollRef,
    triggerLoadEarlier,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-syncs scroll pinning and native glass bubble rects when streaming bubbles or panel height resize
  useEffect(() => {
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (content === null || scroller === null) return;
    const stopContent = observeResize(content, () => {
      if (stickToBottomRef.current && !prependActiveRef.current) {
        scroller.scrollTop = scroller.scrollHeight;
      }
      updateScrollFlags(scroller);
      onGeometryChange();
    });
    const stopScroller = observeResize(scroller, () => {
      if (stickToBottomRef.current && !prependActiveRef.current) {
        scroller.scrollTop = scroller.scrollHeight;
      }
      updateScrollFlags(scroller);
      onGeometryChange();
    });
    return () => {
      stopContent();
      stopScroller();
    };
  }, [scrollRef, updateScrollFlags, onGeometryChange]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers upward infinite scroll automatically whenever the top sentinel enters the pre-fetch band
  useEffect(() => {
    const scroller = scrollRef.current;
    const sentinel = topSentinelRef.current;
    if (!open || scroller === null || sentinel === null || !hasAnyEarlier) {
      return;
    }
    if (typeof IntersectionObserver !== "function") return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          triggerLoadEarlier({ ignoreError: false, allowAtBottom: false });
        }
      },
      {
        root: scroller,
        rootMargin: `${FLOATING_BOT_INFINITE_SCROLL_THRESHOLD_PX}px 0px 0px 0px`,
        threshold: 0,
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [open, hasAnyEarlier, scrollRef, triggerLoadEarlier]);

  const handleScroll = () => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    updateScrollFlags(scroller);
    if (prependActiveRef.current || threadHistory.loading || loadingInFlightRef.current) {
      prependAnchorRef.current = captureTopVisibleBubbleAnchor(scroller);
    }
    onGeometryChange();
    if (hasAnyEarlier) {
      triggerLoadEarlier({ ignoreError: false, allowAtBottom: false });
    }
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (event.deltaY < 0) {
      jumpingToLatestRef.current = false;
      const scroller = scrollRef.current;
      if (scroller !== null && scroller.scrollTop <= 4 && hasAnyEarlier) {
        triggerLoadEarlier({ ignoreError: false, allowAtBottom: true });
      }
    }
  };

  const handlePointerDown = () => {
    jumpingToLatestRef.current = false;
  };

  const jumpToLatest = () => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    const reducedMotion =
      ownerWindow.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    stickToBottomRef.current = true;
    jumpingToLatestRef.current = !reducedMotion;
    setShowJumpLatest(false);
    scroller.scrollTo({
      top: scroller.scrollHeight,
      behavior: reducedMotion ? "auto" : "smooth",
    });
    onGeometryChange();
  };

  return (
    <div
      data-floating-bot-feed-viewport=""
      className="pointer-events-none relative flex min-h-0 flex-1 flex-col"
    >
      <div
        ref={scrollRef}
        data-slot="floating-bot-feed"
        onScroll={handleScroll}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        className={cn(
          "floating-bot-feed flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain select-text",
          desktopPanel || scrolledFromTop || showJumpLatest
            ? "pointer-events-auto"
            : "pointer-events-none",
        )}
      >
        <div
          ref={contentRef}
          className="pointer-events-auto mt-auto flex shrink-0 flex-col gap-1.5 pt-2"
        >
          <div ref={topSentinelRef} className="h-px w-full shrink-0" aria-hidden />

          {threadHistory.loading ? (
            <div className="flex justify-center py-1">
              <span
                data-floating-glass-rect="bubble"
                data-floating-glass-radius="999"
                className="floating-bot-glass-island inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-3xs text-muted-foreground"
              >
                <Spinner size="xs" tone="muted" />
                {gt`Loading earlier…`}
              </span>
            </div>
          ) : threadHistory.error !== null && hasAnyEarlier ? (
            <div className="flex justify-center py-1">
              <button
                type="button"
                data-floating-glass-rect="bubble"
                data-floating-glass-radius="999"
                onClick={() => triggerLoadEarlier({ ignoreError: true, allowAtBottom: true })}
                className="floating-bot-glass-island inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-3xs text-error-foreground transition-opacity hover:opacity-90"
              >
                <RotateCwIcon aria-hidden className="size-3" />
                {gt`Retry loading earlier`}
              </button>
            </div>
          ) : null}

          {bubbles.length === 0 ? (
            <div className="flex justify-center py-3">
              <div
                data-floating-glass-rect="bubble"
                data-floating-glass-radius="16"
                className="floating-bot-glass-island rounded-2xl px-3 py-2 text-xs text-muted-foreground"
              >
                {gt`Ask Bot anything…`}
              </div>
            </div>
          ) : (
            bubbles.map((bubble) => (
              <FloatingBotBubbleRow
                key={bubble.id}
                bubble={bubble}
                threadRef={threadRef}
                workspaceRoot={workspaceRoot}
                onOpenMain={onOpenMain}
              />
            ))
          )}
        </div>
      </div>

      {showJumpLatest ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-1.5 z-20 flex justify-center">
          <button
            type="button"
            onClick={jumpToLatest}
            className="pointer-events-auto inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-popover/92 px-2.5 py-1 text-3xs font-medium text-popover-foreground shadow-md backdrop-blur-md transition-opacity hover:opacity-95"
          >
            <ArrowDownIcon aria-hidden className="size-3" />
            {gt`Latest`}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function FloatingBotBubbleRow({
  bubble,
  threadRef,
  workspaceRoot,
  onOpenMain,
}: {
  readonly bubble: FloatingBotBubble;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly onOpenMain: () => void;
}) {
  switch (bubble.kind) {
    case "user":
      return <FloatingBotUserBubble bubble={bubble} />;
    case "assistant":
      return (
        <FloatingBotAssistantBubble
          bubble={bubble}
          threadRef={threadRef}
          workspaceRoot={workspaceRoot}
        />
      );
    case "work":
      return <FloatingBotWorkPill bubble={bubble} onOpenMain={onOpenMain} />;
    case "error":
      return (
        <div
          data-floating-bubble-id={bubble.id}
          data-floating-glass-rect="bubble"
          data-floating-glass-radius="12"
          className="floating-bot-glass-island floating-bot-bubble-error self-start max-w-[92%] rounded-xl px-2.5 py-1.5 text-2xs text-error-foreground"
        >
          <span className="inline-flex items-start gap-1.5">
            <AlertCircleIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
            <span className="wrap-anywhere">{bubble.message}</span>
          </span>
        </div>
      );
    case "notice":
      return (
        <div data-floating-bubble-id={bubble.id} className="flex justify-center py-0.5">
          <span
            data-floating-glass-rect="bubble"
            data-floating-glass-radius="999"
            className="floating-bot-glass-island max-w-[88%] truncate rounded-full px-2.5 py-0.5 text-3xs text-muted-foreground"
          >
            {bubble.label}
          </span>
        </div>
      );
  }
}

function FloatingBotUserBubble({
  bubble,
}: {
  readonly bubble: Extract<FloatingBotBubble, { readonly kind: "user" }>;
}) {
  return (
    <div
      data-slot="floating-bot-user-bubble"
      data-floating-bubble-id={bubble.id}
      data-floating-glass-rect="bubble"
      data-floating-glass-radius="16"
      className={cn(
        "floating-bot-glass-island floating-bot-bubble-user self-end max-w-[84%] rounded-2xl px-2.5 py-1.5 text-xs leading-snug text-foreground",
        bubble.pending && "opacity-75",
      )}
    >
      {bubble.attachments.length > 0 ? (
        <div className="mb-1 flex flex-wrap gap-1">
          {bubble.attachments.map((attachment) => (
            <span
              key={attachment.id}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-foreground/12 bg-foreground/8 px-1.5 py-0.5 text-3xs text-foreground/85"
            >
              {attachment.kind === "image" ? (
                <ImageIcon aria-hidden className="size-2.5 shrink-0" />
              ) : (
                <FileIcon aria-hidden className="size-2.5 shrink-0" />
              )}
              <span className="truncate">{attachment.name}</span>
            </span>
          ))}
        </div>
      ) : null}
      {bubble.text ? <p className="whitespace-pre-wrap wrap-anywhere">{bubble.text}</p> : null}
    </div>
  );
}

function FloatingBotAssistantBubble({
  bubble,
  threadRef,
  workspaceRoot,
}: {
  readonly bubble: Extract<FloatingBotBubble, { readonly kind: "assistant" }>;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const liveText = useAssistantMessageText(threadRef, bubble.streaming ? bubble.itemId : undefined);
  const text = bubble.streaming && liveText !== null ? liveText : bubble.text;
  const [copied, setCopied] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending copy confirmation timer if the bubble unmounts
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) ownerWindow.clearTimeout(copyTimerRef.current);
    };
  }, [ownerWindow]);

  const handleCopy = () => {
    void writeTextToClipboard(text)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) ownerWindow.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = ownerWindow.setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1400);
      })
      .catch(() => {});
  };

  if (text.trim().length === 0 && !bubble.streaming) return null;

  return (
    <div
      data-slot="floating-bot-assistant-bubble"
      data-floating-bubble-id={bubble.id}
      data-floating-glass-rect="bubble"
      data-floating-glass-radius="16"
      className="floating-bot-glass-island group relative self-start max-w-[94%] rounded-2xl px-2.5 py-1.5 text-xs leading-snug text-foreground"
    >
      <div className="flex items-start gap-1">
        {bubble.botMessage !== undefined ? (
          <BotEmotionDotButton
            meta={bubble.botMessage}
            expanded={inspectorOpen}
            onToggle={() => setInspectorOpen((open) => !open)}
            className="mt-0.5 -ml-0.5"
          />
        ) : null}
        <div className="min-w-0 flex-1">
          {text.length > 0 ? (
            <ChatMarkdown
              text={text}
              cwd={workspaceRoot ?? undefined}
              environmentId={threadRef.environmentId}
              threadRef={threadRef}
              isStreaming={bubble.streaming}
              streamingId={bubble.itemId}
              mediaSizes={bubble.mediaSizes}
              className="floating-bot-md text-xs! leading-snug!"
            />
          ) : (
            <span className="inline-flex items-center gap-1.5 text-2xs text-muted-foreground">
              <Spinner size="xs" tone="muted" />
              {gt`Thinking…`}
            </span>
          )}
          {bubble.botMessage !== undefined && inspectorOpen ? (
            <BotEmotionInspector meta={bubble.botMessage} />
          ) : null}
        </div>
        {!bubble.streaming && text.length > 0 ? (
          <button
            type="button"
            onClick={handleCopy}
            aria-label={copied ? gt`Copied` : gt`Copy message`}
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-foreground/10 hover:text-foreground focus-visible:opacity-100"
          >
            {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function FloatingBotWorkPill({
  bubble,
  onOpenMain,
}: {
  readonly bubble: Extract<FloatingBotBubble, { readonly kind: "work" }>;
  readonly onOpenMain: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      data-slot="floating-bot-work-pill"
      data-floating-bubble-id={bubble.id}
      data-floating-glass-rect="bubble"
      data-floating-glass-radius={expanded ? "12" : "999"}
      className={cn(
        "floating-bot-glass-island self-start max-w-[92%] text-3xs text-muted-foreground",
        expanded ? "rounded-xl px-2.5 py-1.5" : "rounded-full px-2 py-0.5",
      )}
    >
      <button
        type="button"
        onClick={() => setExpanded((current) => !current)}
        aria-expanded={expanded}
        className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left hover:text-foreground"
      >
        {bubble.running ? (
          <span className="size-1.5 shrink-0 rounded-full bg-info motion-safe:animate-status-pulse" />
        ) : expanded ? (
          <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
        ) : (
          <ChevronRightIcon aria-hidden className="size-3 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate font-mono">{bubble.summary}</span>
      </button>

      {expanded ? (
        <div className="mt-1.5 flex flex-col gap-1 border-t border-foreground/10 pt-1.5">
          {bubble.steps.map((step) => (
            <div key={step.id} className="flex items-start gap-1.5 font-mono">
              <span
                aria-hidden
                className={cn(
                  "mt-1 size-1.5 shrink-0 rounded-full",
                  step.status === "running"
                    ? "bg-info motion-safe:animate-status-pulse"
                    : step.status === "error"
                      ? "bg-error"
                      : "bg-success/80",
                )}
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-foreground/85">{step.label}</div>
                {step.detail ? (
                  <div className="truncate text-muted-foreground/80">{step.detail}</div>
                ) : null}
              </div>
            </div>
          ))}
          <div className="flex justify-end pt-0.5">
            <Button size="xs" variant="ghost" onClick={onOpenMain}>
              <ExternalLinkIcon aria-hidden />
              {gt`Open in main`}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
