import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ProviderMentionSkill } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { useGT, useMessages } from "gt-react";
import { AlertCircleIcon, ArrowDownIcon, CheckIcon, CopyIcon, RotateCwIcon } from "lucide-react";
import {
  type CSSProperties,
  Fragment,
  type ReactNode,
  type Ref,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { flashBotMessage } from "../../botMessageJump";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  computeFloatingBotFeedFade,
  floatingBotFeedMaskProperties,
  NO_FLOATING_BOT_FEED_FADE,
  stepSpring,
  type FloatingBotFeedFade,
  type SpringState,
} from "../../lib/floatingBotSpring";
import { attachmentContextRecord } from "../../lib/composerContextRecords";
import { observeResize } from "../../lib/observeResize";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { selectMessageImageResources } from "../../session-logic";
import { botWorkspaceRootAtom } from "../../state/bot";
import {
  useQuietThreadProjection,
  useQuietThreadShellSelector,
  useThreadHistory,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { type ChatFileAttachment, isImageAttachment } from "../../types";
import ChatMarkdown, { type ChatMarkdownContextReference } from "../ChatMarkdown";
import { BotQuestionCard, useBotQuestionsByMessage } from "../botWork/BotQuestions";
import { BotEmotionDotButton, BotEmotionInspector } from "../chat/BotEmotionDot";
import { MessageDeliveryStatusLabels } from "../chat/ThreadDeliveryStatusRefresh";
import { hasThreadDeliveryStatus } from "../ThreadDeliveryStatusBadge";
import {
  buildAttachmentVideoPreview,
  buildExpandedImagePreview,
  type ExpandedImagePreview,
} from "../chat/ExpandedImagePreview";
import {
  partitionUserMessageFiles,
  resolveUserMessageAttachments,
} from "../chat/TimelineUserMessageRow.logic";
import {
  UserMessageBody,
  UserMessageContextReference,
  UserMessageMediaGrid,
} from "../chat/TimelineUserMessageRow";
import { UserMessageContextReferenceChip } from "../chat/UserMessageContextChips";
import { InlineAudioPreview } from "../files/InlineAudioPreview";
import { Spinner } from "../ui/spinner";
import { formatBotMessageTimestamp, is24HourFromTimestampFormat } from "./botMessageTimestamp";
import { FloatingBotAutomationRow } from "./FloatingBotAutomationRow";
import {
  computePreservedUpwardScrollTop,
  deriveFloatingBotBubbles,
  FLOATING_BOT_INFINITE_SCROLL_THRESHOLD_PX,
  resolveFloatingBotDeliveryStatusBubbleId,
  shouldAutoLoadEarlierFloatingBotHistory,
  type FloatingBotBubble,
  type FloatingBotOptimisticMessage,
} from "./floatingBotTimeline";
import { useBotBubbleThemeStyle } from "./useBotBubbleThemeStyle";

const NO_SKILLS: ReadonlyArray<ProviderMentionSkill> = [];
const selectDeliveryStatus = (shell: EnvironmentThreadShell | null) =>
  shell?.deliveryStatus ?? null;

// Below this the jump pill would stick out above the part of the feed the dock leaves.
const JUMP_LATEST_MIN_FEED_HEIGHT_PX = 48;
// A run's steps are hidden, so the newest history can hold nothing to show. A feed its messages
// do not fill keeps loading older turns, one turn a load, up to this many loads per opening.
const MAX_FILL_LOADS = 8;
// An arrival glides in on the spring the window opens with, critically damped.
const GLIDE_RESPONSE_SECONDS = 0.22;
const GLIDE_RATE = (2 * Math.PI) / GLIDE_RESPONSE_SECONDS;
const BAND_BLUR_STD_DEVIATION = 8;

interface ScrollAnchorSnapshot {
  readonly bubbleId: string;
  readonly offsetTop: number;
  readonly scrollHeight: number;
  readonly scrollTop: number;
}

// Where the reader left each bot conversation when its feed closed above the newest message. A
// closed panel unmounts its feed, so the place outlives it here, for as long as the page lives.
const readingPlaces = new Map<string, ScrollAnchorSnapshot>();

// A bubble's top below the top of the view, in layout pixels. Its rect is scaled while the open
// spring runs and moved while an arrival glides in. The content box is its offset parent.
function bubbleOffsetInView(scroller: HTMLDivElement, node: HTMLElement): number {
  return node.offsetTop - scroller.scrollTop;
}

function captureTopVisibleBubbleAnchor(scroller: HTMLDivElement): ScrollAnchorSnapshot | null {
  const nodes = scroller.querySelectorAll<HTMLElement>("[data-floating-bubble-id]");
  for (const node of nodes) {
    const offsetTop = bubbleOffsetInView(scroller, node);
    if (offsetTop + node.offsetHeight > 1) {
      const bubbleId = node.getAttribute("data-floating-bubble-id");
      if (bubbleId) {
        return {
          bubbleId,
          offsetTop,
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

/** False when the anchor's bubble is no longer loaded. */
function scrollToAnchor(scroller: HTMLDivElement, anchor: ScrollAnchorSnapshot): boolean {
  const node = findBubbleElement(scroller, anchor.bubbleId);
  if (node === null) return false;
  const delta = bubbleOffsetInView(scroller, node) - anchor.offsetTop;
  if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
  return true;
}

/** The last bubble, and how far the feed reaches below its top. An arrival makes that longer. */
interface FeedTail {
  readonly bubbleId: string;
  readonly reach: number;
}

function captureFeedTail(content: HTMLDivElement, dockInset: number): FeedTail | null {
  const nodes = content.querySelectorAll<HTMLElement>("[data-floating-bubble-id]");
  const last = nodes[nodes.length - 1];
  const bubbleId = last?.getAttribute("data-floating-bubble-id");
  if (last === undefined || !bubbleId) return null;
  return { bubbleId, reach: content.offsetHeight - dockInset - last.offsetTop };
}

export function FloatingBotFeed({
  threadRef,
  open,
  desktopPanel,
  pane = false,
  keepPlace = false,
  optimisticMessages,
  working,
  onPruneOptimisticMessages,
  onExpandImage,
  onOpenFile,
  fadeRef,
  onGeometryChange,
  onGeometryFrame,
  tail,
  footer,
  dock,
  feedVisible = true,
  feedRevealRef,
  scrollToEndRef,
  startInset = 0,
  endInset = 0,
  jump = null,
  onJumped,
}: {
  /** Pane only. A message to scroll to and ring once its bubble is drawn, then `onJumped`. */
  readonly jump?: { readonly itemId: string } | null;
  readonly onJumped?: () => void;
  readonly threadRef: ScopedThreadRef;
  readonly open: boolean;
  readonly desktopPanel: boolean;
  /** The feed fills a pane of the main window: the chat's type size, on the pane's surface. */
  readonly pane?: boolean;
  /** Pane only. Scrollable end-of-conversation content (such as queued turns) placed after the bubbles. */
  readonly tail?: ReactNode;
  /**
   * Pane only. Pinned at the bottom with the jump pill above it, while the bubbles scroll behind
   * it, so the feed and its scrollbar still span the whole pane.
   */
  readonly footer?: ReactNode;
  /**
   * The floating panel's dock. It floats over the feed's bottom edge, outside the scroller and its
   * fade: the bubbles scroll behind it, and the newest one stops above it.
   */
  readonly dock?: ReactNode;
  /** False in composer-only state: hides the scrollable feed while keeping the dock mounted. */
  readonly feedVisible?: boolean;
  /** Applied to the feed scroller so the host can spring-unfold it out of the composer. */
  readonly feedRevealRef?: RefObject<HTMLDivElement | null>;
  /** Pane only. Exposes the feed's jump-to-latest callback for the bottom status bar. */
  readonly scrollToEndRef?: Ref<() => void>;
  /**
   * The height the host draws over the feed's top edge. The oldest message starts below it, the dock
   * never grows into it, and the top fade begins once messages scroll under it.
   */
  readonly startInset?: number;
  /** The height the host draws over the feed's bottom edge, kept below the footer. */
  readonly endInset?: number;
  /**
   * The feed reopens on the place the reader left above the newest message, and comes down to a
   * message they send from it. For a panel that unmounts its feed when it closes.
   */
  readonly keepPlace?: boolean;
  readonly optimisticMessages: ReadonlyArray<FloatingBotOptimisticMessage>;
  /** The bot is on a run. The feed shows that as an animation, never as the run's steps. */
  readonly working: boolean;
  readonly onPruneOptimisticMessages: (messageIds: ReadonlyArray<string>) => void;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
  readonly onOpenFile: (file: ChatFileAttachment) => void;
  /** The fade the feed currently shows, for the host to mirror onto the native glass. */
  readonly fadeRef: RefObject<FloatingBotFeedFade>;
  readonly onGeometryChange: () => void;
  /** The feed moved its bubbles in a frame it drives itself; the host mirrors them in that frame. */
  readonly onGeometryFrame: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const botBubbleThemeStyle = useBotBubbleThemeStyle();
  const visibleTurnItems = useTimelineVisibleTurnItems(threadRef);
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const threadHistory = useThreadHistory(threadRef);
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(threadRef.environmentId));
  const loadEarlierHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier floating bot history",
    reportFailure: false,
  });

  const threadKey = scopedThreadKey(threadRef);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const pendingPlaceRef = useRef<ScrollAnchorSnapshot | null>(null);
  const lastReadingPlaceRef = useRef<ScrollAnchorSnapshot | null>(null);
  const jumpingToLatestRef = useRef(false);
  const prependActiveRef = useRef(false);
  const prependAnchorRef = useRef<ScrollAnchorSnapshot | null>(null);
  const loadingInFlightRef = useRef(false);
  const previousLoadingRef = useRef(false);
  const lastLoadItemCountRef = useRef(0);
  const lastLoadFirstItemIdRef = useRef<string | null>(null);
  const fillLoadsRef = useRef(0);
  const appliedFadeKeyRef = useRef("");
  const appliedScrollbarWidthRef = useRef(0);
  const tailRef = useRef<FeedTail | null>(null);
  // How far below their place the bubbles are drawn while an arrival glides in.
  const glideRef = useRef<SpringState>({ x: 0, v: 0, target: 0 });
  const glideRafIdRef = useRef<number | null>(null);

  const [scrolledFromTop, setScrolledFromTop] = useState(false);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const hasDock = dock !== undefined;
  const [measuredDockInset, setMeasuredDockInset] = useState<number | null>(null);
  const dockInset = hasDock ? (measuredDockInset ?? 0) : 0;
  const dockReady = !hasDock || measuredDockInset !== null;
  const [dockCovering, setDockCovering] = useState(false);
  const [dockBandTop, setDockBandTop] = useState(0);
  const [startCovering, setStartCovering] = useState(false);
  const [startBandBottom, setStartBandBottom] = useState(0);
  const blurId = useId();
  const dockBlurId = `${blurId}-dock-blur`;
  const startBlurId = `${blurId}-start-blur`;

  const derivedBubbles = deriveFloatingBotBubbles({
    visibleTurnItems,
    optimisticMessages,
    unfinishedRunIds: new Set(
      projection?.runs.flatMap((run) => (run.status === "completed" ? [] : [run.id])),
    ),
    resolve: m,
  });
  const bubbles = pane
    ? derivedBubbles.filter((bubble) => bubble.kind !== "automation")
    : derivedBubbles;
  const rawDeliveryStatus = useQuietThreadShellSelector(
    pane ? threadRef : null,
    selectDeliveryStatus,
  );
  const deliveryStatus = hasThreadDeliveryStatus(rawDeliveryStatus) ? rawDeliveryStatus : null;
  const deliveryStatusBubbleId =
    pane && deliveryStatus !== null
      ? resolveFloatingBotDeliveryStatusBubbleId({ bubbles, visibleTurnItems, deliveryStatus })
      : null;
  const questionsByMessage = useBotQuestionsByMessage(threadRef);
  const firstBubbleId = bubbles[0]?.id ?? null;
  const firstItemId = visibleTurnItems[0]?.item.id ?? null;
  const lastBubble = bubbles.at(-1);
  const lastBubbleId = lastBubble?.id ?? null;
  // After its final reply the bot only repeats that text to end the run.
  const showWorking =
    lastBubble?.kind === "user"
      ? working || lastBubble.pending
      : working && !(lastBubble?.kind === "assistant" && lastBubble.botMessage?.final === true);
  // A merged error or automation run changes no id and no length, yet its row can grow.
  const mergedCount = bubbles.reduce(
    (sum, bubble) =>
      sum +
      (bubble.kind === "error"
        ? bubble.count
        : bubble.kind === "automation"
          ? bubble.runs.length
          : 0),
    0,
  );
  const feedLayoutKey = `${firstBubbleId ?? ""}|${lastBubbleId ?? ""}|${bubbles.length}|${mergedCount}|${threadHistory.loading ? "1" : "0"}|${showWorking ? "1" : "0"}`;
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
                ({ item }) =>
                  item.type === "user_message" &&
                  item.messageId === opt.id &&
                  // A queued message has no bubble of its own until its run starts.
                  !(item.inputIntent === "queued_turn" && item.status === "pending"),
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
    // Growing content and a shrinking viewport also move the end away, and the scroll event of
    // the last stick can arrive before the resize that sticks again. Only scrolling up leaves it.
    const scrolledUp = scroller.scrollTop < lastScrollTopRef.current;
    lastScrollTopRef.current = scroller.scrollTop;
    if (distanceFromBottom <= 28) {
      jumpingToLatestRef.current = false;
      stickToBottomRef.current = true;
    } else if (scrolledUp && !jumpingToLatestRef.current) {
      stickToBottomRef.current = false;
    }

    const viewportHeight = scroller.parentElement?.clientHeight ?? scroller.clientHeight;
    const nextJump =
      !jumpingToLatestRef.current &&
      distanceFromBottom > 72 &&
      scroller.scrollHeight - scroller.clientHeight > 60 &&
      viewportHeight - dockInset >= JUMP_LATEST_MIN_FEED_HEIGHT_PX;
    setShowJumpLatest((current) => (current === nextJump ? current : nextJump));

    // Gliding bubbles are drawn that far from their place, so covering and edge fades follow them.
    const glide = glideRef.current.x;
    const nextCovering = hasDock && distanceFromBottom + glide > 1;
    setDockCovering((current) => (current === nextCovering ? current : nextCovering));
    const nextStartCovering = hasDock && startInset > 0 && scroller.scrollTop - glide > 0;
    setStartCovering((current) => (current === nextStartCovering ? current : nextStartCovering));
    const dock = dockRef.current;
    if (dock !== null) {
      const nextBandTop = dock.offsetTop - scroller.offsetTop;
      setDockBandTop((current) => (current === nextBandTop ? current : nextBandTop));
    }
    const nextStartBandBottom = startInset - scroller.offsetTop;
    setStartBandBottom((current) =>
      current === nextStartBandBottom ? current : nextStartBandBottom,
    );

    const scrollbarWidth = scroller.offsetWidth - scroller.clientWidth;
    if (scrollbarWidth !== appliedScrollbarWidthRef.current) {
      appliedScrollbarWidthRef.current = scrollbarWidth;
      scroller.style.setProperty("--floating-bot-feed-scrollbar", `${scrollbarWidth}px`);
    }

    const nextScrolled = scroller.scrollTop > 4;
    setScrolledFromTop((current) => (current === nextScrolled ? current : nextScrolled));
    if (keepPlace && pendingPlaceRef.current === null) {
      lastReadingPlaceRef.current = stickToBottomRef.current
        ? null
        : captureTopVisibleBubbleAnchor(scroller);
    }

    const fade = computeFloatingBotFeedFade({
      scrollTop: scroller.scrollTop - glide - startInset,
      distanceFromBottom: distanceFromBottom + glide,
    });
    const fadeKey = `${fade.top}:${fade.bottom}:${viewportHeight}`;
    if (appliedFadeKeyRef.current !== fadeKey) {
      appliedFadeKeyRef.current = fadeKey;
      fadeRef.current = fade;
      for (const [name, value] of floatingBotFeedMaskProperties(fade, viewportHeight)) {
        scroller.style.setProperty(name, value);
      }
    }
  });

  const drawGlide = useStableCallback(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (scroller === null || content === null) return;
    const offset = glideRef.current.x;
    content.style.translate = offset === 0 ? "" : `0 ${offset.toFixed(2)}px`;
    updateScrollFlags(scroller);
    onGeometryFrame();
  });

  const endGlide = useStableCallback(() => {
    if (glideRafIdRef.current !== null) {
      ownerWindow.cancelAnimationFrame(glideRafIdRef.current);
      glideRafIdRef.current = null;
    }
    if (glideRef.current.x === 0) return;
    glideRef.current.x = 0;
    glideRef.current.v = 0;
    drawGlide();
  });

  /**
   * Records the feed's tail. On an arrival, the bubbles first stay where they were and then glide
   * up to their new place on the spring the window opens with, so a second arrival joins the first.
   */
  const followTail = useStableCallback((arrival: boolean) => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (scroller === null || content === null) return;
    const previous = tailRef.current;
    tailRef.current = captureFeedTail(content, dockInset);
    if (!arrival || previous === null) return;
    const anchor = findBubbleElement(scroller, previous.bubbleId);
    if (anchor === null) return;
    const rise = content.offsetHeight - dockInset - anchor.offsetTop - previous.reach;
    // Offsets are whole pixels of a layout that is not, so one pixel is rounding.
    if (Math.abs(rise) < 2) return;
    if (ownerWindow.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true) return;

    const glide = glideRef.current;
    // Farther than the feed is tall, the bubbles would only cross it faster.
    const limit = scroller.clientHeight;
    glide.x = Math.max(-limit, Math.min(limit, glide.x + rise));
    // Carried over faster than this, the bubbles would pass their place and come back.
    const speed = GLIDE_RATE * Math.abs(glide.x);
    glide.v = Math.max(-speed, Math.min(speed, glide.v));
    content.style.translate = `0 ${glide.x.toFixed(2)}px`;
    if (glideRafIdRef.current !== null) return;

    let previousTime: number | null = null;
    const step = (timestamp: number) => {
      const dt = previousTime === null ? 1 / 120 : (timestamp - previousTime) / 1000;
      previousTime = timestamp;
      // The spring settles to a thousandth of its unit, which here is a pixel nobody sees.
      if (
        stepSpring(glide, dt, 1.0, GLIDE_RESPONSE_SECONDS) ||
        (Math.abs(glide.x) < 0.25 && Math.abs(glide.v) < 10)
      ) {
        glide.x = 0;
        glide.v = 0;
        glideRafIdRef.current = null;
      } else {
        glideRafIdRef.current = ownerWindow.requestAnimationFrame(step);
      }
      drawGlide();
    };
    glideRafIdRef.current = ownerWindow.requestAnimationFrame(step);
  });

  const triggerLoadEarlier = useStableCallback(
    (options?: { readonly ignoreError?: boolean; readonly allowAtBottom?: boolean }) => {
      const ignoreError = options?.ignoreError === true;
      const allowAtBottom = options?.allowAtBottom === true;
      const scroller = scrollRef.current;
      if (scroller === null || loadingInFlightRef.current || threadHistory.loading) return;
      if (!ignoreError && threadHistory.error !== null) return;
      const fill =
        scroller.scrollHeight <= scroller.clientHeight && fillLoadsRef.current < MAX_FILL_LOADS;
      if (!fill && !allowAtBottom && stickToBottomRef.current) return;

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

      if (fill) {
        // Nothing scrolls yet, so the feed stays on its newest bubble while older ones arrive.
        fillLoadsRef.current += 1;
      } else {
        if (allowAtBottom) {
          stickToBottomRef.current = false;
          jumpingToLatestRef.current = false;
        }
        prependActiveRef.current = true;
        prependAnchorRef.current = captureTopVisibleBubbleAnchor(scroller);
      }
      lastLoadItemCountRef.current = visibleTurnItems.length;
      lastLoadFirstItemIdRef.current = firstItemId;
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

  // A place waits for the conversation to load: the feed can mount before its bubbles arrive.
  const restorePendingPlace = useStableCallback((scroller: HTMLDivElement) => {
    const place = pendingPlaceRef.current;
    if (place === null || scroller.querySelector("[data-floating-bubble-id]") === null) return;
    pendingPlaceRef.current = null;
    stickToBottomRef.current = !scrollToAnchor(scroller, place);
  });

  const reconcileFeedScroll = useStableCallback((isLoadingHistory: boolean) => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    restorePendingPlace(scroller);
    followTail(open && stickToBottomRef.current && !prependActiveRef.current);

    if (prependActiveRef.current) {
      const anchor = prependAnchorRef.current;
      if (anchor !== null && !scrollToAnchor(scroller, anchor)) {
        scroller.scrollTop = computePreservedUpwardScrollTop(
          anchor.scrollHeight,
          anchor.scrollTop,
          scroller.scrollHeight,
        );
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the dock's height in the frame it changes, so the newest bubble always stops above the dock
  useLayoutEffect(() => {
    const element = hasDock ? dockRef.current : null;
    if (element === null) return;
    setMeasuredDockInset(element.offsetHeight);
    return observeResize(element, () => setMeasuredDockInset(element.offsetHeight));
  }, [hasDock]);

  const newestSentAt = optimisticMessages.at(-1)?.createdAt ?? "";
  const shownSentAtRef = useRef(newestSentAt);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a message the reader just sent brings the feed down to it from a place further up
  useLayoutEffect(() => {
    if (!keepPlace || newestSentAt <= shownSentAtRef.current) return;
    shownSentAtRef.current = newestSentAt;
    readingPlaces.delete(threadKey);
    lastReadingPlaceRef.current = null;
    pendingPlaceRef.current = null;
    stickToBottomRef.current = true;
    jumpingToLatestRef.current = false;
    prependActiveRef.current = false;
    prependAnchorRef.current = null;
  }, [keepPlace, newestSentAt, threadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens on the place the reader left above the newest message, or on the newest message, and records that place when the feed closes or collapses
  useLayoutEffect(() => {
    if (!feedVisible) {
      fadeRef.current = NO_FLOATING_BOT_FEED_FADE;
      appliedFadeKeyRef.current = "";
      tailRef.current = null;
      endGlide();
      onGeometryChange();
      return;
    }
    const scroller = scrollRef.current;
    if (!open || !dockReady || scroller === null) return;
    pendingPlaceRef.current = (keepPlace ? readingPlaces.get(threadKey) : undefined) ?? null;
    stickToBottomRef.current = true;
    jumpingToLatestRef.current = false;
    prependActiveRef.current = false;
    prependAnchorRef.current = null;
    fillLoadsRef.current = 0;
    restorePendingPlace(scroller);
    if (stickToBottomRef.current) scroller.scrollTop = scroller.scrollHeight;
    updateScrollFlags(scroller);
    onGeometryChange();
    return () => {
      // A place still pending means the conversation never loaded, so that place stands.
      if (!keepPlace || pendingPlaceRef.current !== null) return;
      const place = stickToBottomRef.current
        ? null
        : scroller.isConnected
          ? captureTopVisibleBubbleAnchor(scroller)
          : lastReadingPlaceRef.current;
      if (place === null) readingPlaces.delete(threadKey);
      else readingPlaces.set(threadKey, place);
    };
  }, [
    open,
    feedVisible,
    dockReady,
    keepPlace,
    threadKey,
    scrollRef,
    fadeRef,
    endGlide,
    restorePendingPlace,
    updateScrollFlags,
    onGeometryChange,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls to the message a question asked for once its bubble is drawn, and leaves the end so the feed stays there
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const node =
      jump === null || scroller === null ? null : findBubbleElement(scroller, jump.itemId);
    if (node === null || scroller === null) return;
    stickToBottomRef.current = false;
    jumpingToLatestRef.current = false;
    pendingPlaceRef.current = null;
    prependActiveRef.current = false;
    prependAnchorRef.current = null;
    // Instant: a smooth scroll still sits at the end when the scroll flags run, which stick the
    // feed to its end again and cancel the scroll.
    const offset = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop += offset - scroller.clientHeight / 4;
    flashBotMessage(node);
    onJumped?.();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a jump that arrives before its bubble is drawn lands when the bubbles change
  }, [jump, feedLayoutKey, onJumped]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preserves reader anchor across head prepends, gap loads, and loading-pill layout shifts
  useLayoutEffect(() => {
    if (!feedVisible || !dockReady || feedLayoutKey.length === 0) return;
    reconcileFeedScroll(threadHistory.loading);
  }, [feedVisible, dockReady, feedLayoutKey, threadHistory.loading, reconcileFeedScroll]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- chains the next earlier history page when a completed load still leaves the reader inside the top threshold
  useEffect(() => {
    const wasLoading = previousLoadingRef.current;
    previousLoadingRef.current = threadHistory.loading;
    if (!wasLoading || threadHistory.loading || !open || !feedVisible || !hasAnyEarlier) return;
    // The store has already transitioned loading -> false, so clear loadingInFlightRef ahead of .finally().
    loadingInFlightRef.current = false;
    const scroller = scrollRef.current;
    if (threadHistory.error !== null || scroller === null) return;
    const filled = scroller.scrollHeight > scroller.clientHeight;
    if (
      filled &&
      (stickToBottomRef.current || scroller.scrollTop > FLOATING_BOT_INFINITE_SCROLL_THRESHOLD_PX)
    ) {
      return;
    }
    const madeProgress =
      visibleTurnItems.length !== lastLoadItemCountRef.current ||
      firstItemId !== lastLoadFirstItemIdRef.current;
    if (madeProgress) {
      triggerLoadEarlier({ ignoreError: false, allowAtBottom: false });
    }
  }, [
    threadHistory.loading,
    threadHistory.error,
    open,
    feedVisible,
    hasAnyEarlier,
    visibleTurnItems.length,
    firstItemId,
    scrollRef,
    triggerLoadEarlier,
  ]);

  const hasFooter = footer !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-syncs scroll pinning and native glass bubble rects when streaming bubbles, the footer or panel height resize
  useEffect(() => {
    if (!feedVisible) return;
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (content === null || scroller === null) return;
    const footerElement = hasFooter ? footerRef.current : null;
    const stopContent = observeResize(footerElement ? [content, footerElement] : content, () => {
      // A bubble that grows, as streamed text does, is followed at once: a glide would keep its
      // newest line under the fold.
      followTail(false);
      if (stickToBottomRef.current && !prependActiveRef.current) {
        scroller.scrollTop = scroller.scrollHeight;
      }
      updateScrollFlags(scroller);
      // Measured in this frame, after the scroll above: a row that unfolds resizes in every frame,
      // and a frame later the glass would sit one step off its row.
      onGeometryFrame();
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
      endGlide();
    };
  }, [
    feedVisible,
    hasFooter,
    scrollRef,
    updateScrollFlags,
    onGeometryChange,
    onGeometryFrame,
    followTail,
    endGlide,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers upward infinite scroll automatically whenever the top sentinel enters the pre-fetch band
  useEffect(() => {
    const scroller = scrollRef.current;
    const sentinel = topSentinelRef.current;
    if (!open || !feedVisible || scroller === null || sentinel === null || !hasAnyEarlier) {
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
  }, [open, feedVisible, hasAnyEarlier, scrollRef, triggerLoadEarlier]);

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

  const jumpToLatest = useStableCallback(() => {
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
  });

  useImperativeHandle(scrollToEndRef, () => jumpToLatest, [jumpToLatest]);

  const jumpLatest = showJumpLatest ? (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 z-20 mb-1.5 flex justify-center",
        hasFooter && "bottom-full",
      )}
      style={hasFooter ? undefined : { bottom: dockInset }}
    >
      <button
        type="button"
        onClick={jumpToLatest}
        className="pointer-events-auto inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-popover/92 px-2.5 py-1 text-3xs font-medium text-popover-foreground shadow-md backdrop-blur-md transition-opacity hover:opacity-95"
      >
        <ArrowDownIcon aria-hidden className="size-3" />
        {gt`Latest`}
      </button>
    </div>
  ) : null;

  const assignScrollRef = (node: HTMLDivElement | null) => {
    scrollRef.current = node;
    if (feedRevealRef !== undefined) feedRevealRef.current = node;
  };

  return (
    <div
      data-floating-bot-feed-viewport=""
      className="pointer-events-none relative flex min-h-0 flex-1 flex-col"
      style={botBubbleThemeStyle}
    >
      {feedVisible ? (
        <div
          ref={assignScrollRef}
          data-slot="floating-bot-feed"
          data-pane={pane ? "" : undefined}
          onScroll={handleScroll}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          className={cn(
            "floating-bot-feed flex min-h-0 flex-1 origin-bottom flex-col overflow-x-hidden overflow-y-auto overscroll-contain select-text will-change-[transform,opacity]",
            pane && "virtualized-scroll-fade",
            desktopPanel || pane || scrolledFromTop || showJumpLatest
              ? "pointer-events-auto"
              : "pointer-events-none",
          )}
          style={
            {
              "--floating-bot-feed-dock-inset": `${dockInset}px`,
              "--floating-bot-feed-dock-filter": dockCovering ? `url(#${dockBlurId})` : undefined,
              "--floating-bot-feed-start-filter": startCovering
                ? `url(#${startBlurId})`
                : undefined,
            } as CSSProperties
          }
        >
          <div
            className={cn(
              "floating-bot-feed-glide-clip flex shrink-0 grow flex-col",
              pane && "chat-composer-lane",
            )}
          >
            <div
              ref={contentRef}
              data-floating-bot-feed-content=""
              data-loading-history={threadHistory.loading ? "" : undefined}
              className={cn(
                "pointer-events-auto relative mt-auto flex shrink-0 flex-col pt-2",
                pane ? "chat-content-lane gap-3" : "gap-1.5",
              )}
              style={startInset > 0 ? { paddingTop: `calc(0.5rem + ${startInset}px)` } : undefined}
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

              {bubbles.length === 0 && !showWorking && !hasAnyEarlier && !threadHistory.loading ? (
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
                bubbles.map((bubble) => {
                  const questions =
                    bubble.kind === "assistant" ? questionsByMessage.get(bubble.id) : undefined;
                  const bubbleDeliveryStatus =
                    deliveryStatus !== null && bubble.id === deliveryStatusBubbleId
                      ? deliveryStatus
                      : null;
                  const row = (
                    <FloatingBotBubbleRow
                      bubble={bubble}
                      threadRef={threadRef}
                      workspaceRoot={workspaceRoot}
                      pane={pane}
                      timestampFormat={timestampFormat}
                      onExpandImage={onExpandImage}
                      onOpenFile={onOpenFile}
                    />
                  );
                  return (
                    <Fragment key={bubble.id}>
                      {bubbleDeliveryStatus === null ? (
                        row
                      ) : (
                        <div className="flex w-full max-w-full flex-col items-start gap-1.5">
                          {row}
                          <div className="px-1">
                            <MessageDeliveryStatusLabels
                              threadRef={threadRef}
                              status={bubbleDeliveryStatus}
                            />
                          </div>
                        </div>
                      )}
                      {questions === undefined ? null : (
                        <BotQuestionCard
                          botRef={threadRef}
                          questions={questions}
                          surface={pane ? "pane" : "floating"}
                        />
                      )}
                    </Fragment>
                  );
                })
              )}
              {showWorking ? <FloatingBotWorkingBubble /> : null}
              {tail}
              {hasDock ? (
                <div aria-hidden className="shrink-0" style={{ height: dockInset }} />
              ) : null}
            </div>
          </div>
          {hasFooter ? (
            <div
              ref={footerRef}
              className="sticky bottom-0 z-10 flex shrink-0 flex-col bg-background"
              // The footer takes at most 3/5 of what the inset leaves of the feed.
              style={{ maxHeight: `calc((100% - ${endInset}px) * 0.6 + ${endInset}px)` }}
            >
              {jumpLatest}
              {footer}
              <div aria-hidden className="shrink-0" style={{ height: endInset }} />
            </div>
          ) : null}
        </div>
      ) : null}

      {hasFooter || !feedVisible ? null : jumpLatest}
      {hasDock ? (
        <>
          {feedVisible ? (
            /* The panel's window is transparent, so a backdrop-filter on the dock or the drag bar
               only draws a blurred copy over the sharp bubbles. The feed blurs what it draws under
               them. */
            <svg aria-hidden className="absolute size-0">
              <FeedBandBlurFilter id={dockBlurId} top={dockBandTop} />
              {startInset > 0 ? (
                <FeedBandBlurFilter id={startBlurId} top={0} bottom={startBandBottom} />
              ) : null}
            </svg>
          ) : null}
          <div
            ref={dockRef}
            data-floating-bot-feed-dock=""
            className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-1.5"
            style={{ maxHeight: `calc(100% - ${startInset}px)` }}
          >
            {dock}
          </div>
        </>
      ) : null}
    </div>
  );
}

/** Blurs what the feed draws from `top` to `bottom` of its box, or to its end. */
function FeedBandBlurFilter({
  id,
  top,
  bottom,
}: {
  readonly id: string;
  readonly top: number;
  readonly bottom?: number;
}) {
  const height = bottom === undefined ? undefined : bottom - top;
  return (
    <filter id={id} x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
      <feFlood y={top} height={height} result="band" />
      <feComposite in="SourceGraphic" in2="band" operator="in" result="behind" />
      <feGaussianBlur
        in="behind"
        stdDeviation={BAND_BLUR_STD_DEVIATION}
        y={top}
        height={height}
        result="blurred"
      />
      <feComposite in="SourceGraphic" in2="band" operator="out" result="clear" />
      <feMerge>
        <feMergeNode in="clear" />
        <feMergeNode in="blurred" />
      </feMerge>
    </filter>
  );
}

function BotBubbleTimestamp({
  createdAt,
  timestampFormat,
  pane,
  side,
  afterCopyButton = false,
}: {
  readonly createdAt: string;
  readonly timestampFormat: TimestampFormat;
  readonly pane: boolean;
  readonly side: "left" | "right";
  readonly afterCopyButton?: boolean;
}) {
  const parts = formatBotMessageTimestamp(createdAt, {
    is24Hour: is24HourFromTimestampFormat(timestampFormat),
  });
  if (parts === null) return null;
  const sideGapClass =
    side === "left"
      ? pane
        ? "mr-2"
        : "mr-1.5"
      : afterCopyButton
        ? pane
          ? "ml-7.5"
          : "ml-7"
        : pane
          ? "ml-2"
          : "ml-1.5";
  return (
    <div
      className={cn(
        "pointer-events-none relative min-w-0 flex-1 self-end opacity-0 transition-opacity duration-150 motion-reduce:transition-none peer-hover:opacity-100 peer-focus-within:opacity-100",
        sideGapClass,
      )}
    >
      <time
        dateTime={createdAt}
        data-slot="floating-bot-bubble-timestamp"
        className={cn(
          "absolute max-w-full leading-tight text-muted-foreground tabular-nums select-none",
          pane
            ? "bottom-2 text-2xs"
            : "bottom-1 rounded-md border border-border/60 bg-popover/88 px-1 py-0.5 text-3xs shadow-xs backdrop-blur-md",
          side === "left" ? "right-0 text-right" : "left-0 text-left",
        )}
      >
        {parts.date !== null ? (
          <>
            <span className="whitespace-nowrap">{parts.date}</span>{" "}
            <span className="whitespace-nowrap">{parts.time}</span>
          </>
        ) : (
          <span className="whitespace-nowrap">{parts.time}</span>
        )}
      </time>
    </div>
  );
}

function FloatingBotBubbleRow({
  bubble,
  threadRef,
  workspaceRoot,
  pane,
  timestampFormat,
  onExpandImage,
  onOpenFile,
}: {
  readonly bubble: FloatingBotBubble;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly pane: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
  readonly onOpenFile: (file: ChatFileAttachment) => void;
}) {
  switch (bubble.kind) {
    case "user":
      return (
        <FloatingBotUserBubble
          bubble={bubble}
          threadRef={threadRef}
          workspaceRoot={workspaceRoot}
          pane={pane}
          timestampFormat={timestampFormat}
          onExpandImage={onExpandImage}
          onOpenFile={onOpenFile}
        />
      );
    case "assistant":
      return (
        <FloatingBotAssistantBubble
          bubble={bubble}
          threadRef={threadRef}
          workspaceRoot={workspaceRoot}
          pane={pane}
          timestampFormat={timestampFormat}
        />
      );
    case "error":
      return (
        <div className="flex w-full items-end justify-start">
          <div
            data-floating-bubble-id={bubble.id}
            data-floating-glass-rect="bubble"
            data-floating-glass-radius="12"
            className={cn(
              "floating-bot-glass-island peer min-w-0 rounded-xl",
              bubble.tone === "limit" ? "floating-bot-bubble-limit" : "floating-bot-bubble-error",
              pane
                ? "max-w-[min(86%,calc(100%-4rem))] px-3.5 py-2 text-sm"
                : "max-w-[min(82%,calc(100%-4rem))] px-2.5 py-1.5 text-2xs",
            )}
          >
            <span className="inline-flex items-start gap-1.5">
              <AlertCircleIcon
                aria-hidden
                className={cn("mt-0.5 shrink-0", pane ? "size-4" : "size-3")}
              />
              <span className="wrap-anywhere">{bubble.message}</span>
              {bubble.count > 1 ? (
                <span className="shrink-0 font-medium tabular-nums opacity-70">
                  ×{bubble.count}
                </span>
              ) : null}
            </span>
          </div>
          <BotBubbleTimestamp
            createdAt={bubble.createdAt}
            timestampFormat={timestampFormat}
            pane={pane}
            side="right"
          />
        </div>
      );
    case "automation":
      return (
        <FloatingBotAutomationRow
          bubble={bubble}
          environmentId={threadRef.environmentId}
          pane={pane}
        />
      );
  }
}

/**
 * The main timeline's user message, arranged inside one glass bubble: the same image tiles,
 * reference chips and Markdown body. Media stays inside the bubble, because the panel takes
 * clicks only on its glass islands.
 */
function FloatingBotUserBubble({
  bubble,
  threadRef,
  workspaceRoot,
  pane,
  timestampFormat,
  onExpandImage,
  onOpenFile,
}: {
  readonly bubble: Extract<FloatingBotBubble, { readonly kind: "user" }>;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly pane: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
  readonly onOpenFile: (file: ChatFileAttachment) => void;
}) {
  const environmentId = threadRef.environmentId;
  const resources = selectMessageImageResources(bubble.attachments);
  const previewUrls = useAssetUrls(environmentId, resources);
  const images = bubble.attachments.filter(isImageAttachment);
  // The bubble stays the same one once its message is sent, so it keeps the local previews it
  // showed while pending: the tiles do not blink to the file name while the server's copy loads.
  const pendingPreviews = bubble.pending ? images.map((image) => image.previewUrl ?? null) : null;
  const [localPreviews, setLocalPreviews] = useState(pendingPreviews);
  if (
    pendingPreviews !== null &&
    (localPreviews === null ||
      pendingPreviews.length !== localPreviews.length ||
      pendingPreviews.some((url, index) => url !== localPreviews[index]))
  ) {
    setLocalPreviews(pendingPreviews);
  }
  const userImages = images.map((image, imageIndex) => {
    const index = resources.findIndex((resource) => resource.attachmentId === image.id);
    const previewUrl = localPreviews?.[imageIndex] ?? (index < 0 ? undefined : previewUrls[index]);
    return previewUrl ? { ...image, previewUrl } : image;
  });
  const { userVideos, userAudio, otherUserFiles, unknownAttachments } = partitionUserMessageFiles(
    bubble.attachments,
  );
  const { resolvedContext, annotationImages, regularImages, unchippedFiles } =
    resolveUserMessageAttachments({
      text: bubble.text,
      context: bubble.context,
      userImages,
      otherUserFiles,
    });
  const expandVideo = (file: ChatFileAttachment) => {
    const preview = buildAttachmentVideoPreview(environmentId, file);
    if (preview) onExpandImage(preview);
  };
  const renderContextReference = (reference: ChatMarkdownContextReference) => (
    <UserMessageContextReference
      reference={reference}
      recordsById={resolvedContext.recordsById}
      attachments={bubble.attachments}
      userImages={userImages}
      audioFiles={userAudio}
      annotationImages={annotationImages}
      environmentId={environmentId}
      onImageExpand={onExpandImage}
      onFileOpen={onOpenFile}
    />
  );

  return (
    <div className="flex w-full flex-row-reverse items-end justify-start">
      <div
        data-slot="floating-bot-user-bubble"
        data-floating-bubble-id={bubble.id}
        data-floating-glass-rect="bubble"
        data-floating-glass-radius="16"
        className={cn(
          "floating-bot-glass-island floating-bot-bubble-user peer min-w-0 rounded-2xl *:last:mb-0",
          pane
            ? "max-w-[84%] px-3.5 py-2 text-sm leading-relaxed"
            : "max-w-[min(82%,calc(100%-4rem))] px-2.5 py-1.5 text-xs leading-snug",
          bubble.pending && "opacity-75",
        )}
      >
        <UserMessageMediaGrid
          images={regularImages}
          videos={userVideos}
          standalone={false}
          environmentId={environmentId}
          onImageExpand={onExpandImage}
        />
        {userAudio.length > 0 ? (
          <div className="mb-2 flex max-w-full flex-col gap-1">
            {userAudio.map((file) => (
              <InlineAudioPreview
                key={file.id}
                name={file.name}
                voiceDuration={voiceMessageDuration(file)}
                variant="chip"
                environmentId={environmentId}
                resource={
                  file.downloadable === false
                    ? undefined
                    : {
                        _tag: "attachment",
                        attachmentId: file.id,
                        fileName: file.name,
                        mimeType: file.mimeType,
                        disposition: "inline",
                      }
                }
                onOpen={file.downloadable === false ? undefined : () => onOpenFile(file)}
              />
            ))}
          </div>
        ) : null}
        {unchippedFiles.length > 0 || unknownAttachments.length > 0 ? (
          // A file the text does not name shows as the chip its reference would have drawn.
          <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-1">
            {unchippedFiles.map((file) => {
              const record = attachmentContextRecord({ attachment: file, attachmentId: file.id });
              return (
                <UserMessageContextReferenceChip
                  key={file.id}
                  reference={record}
                  record={record}
                  annotationImage={null}
                  attachment={file}
                  onExpandImage={(image) => {
                    const preview = buildExpandedImagePreview(userImages, image.id);
                    if (preview) onExpandImage(preview);
                  }}
                  onExpandVideo={expandVideo}
                  onOpenFile={onOpenFile}
                />
              );
            })}
            {unknownAttachments.map((attachment) => (
              <span key={attachment.id} className="min-w-0 truncate opacity-80">
                {attachment.name}
              </span>
            ))}
          </div>
        ) : null}
        <UserMessageBody
          text={resolvedContext.text}
          renderContextReference={renderContextReference}
          skills={NO_SKILLS}
          markdownCwd={workspaceRoot ?? undefined}
          threadRef={threadRef}
          className={cn("text-inherit", !pane && "floating-bot-md text-xs! leading-snug!")}
        />
      </div>
      <BotBubbleTimestamp
        createdAt={bubble.createdAt}
        timestampFormat={timestampFormat}
        pane={pane}
        side="left"
      />
    </div>
  );
}

function FloatingBotAssistantBubble({
  bubble,
  threadRef,
  workspaceRoot,
  pane,
  timestampFormat,
}: {
  readonly bubble: Extract<FloatingBotBubble, { readonly kind: "assistant" }>;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly pane: boolean;
  readonly timestampFormat: TimestampFormat;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const text = bubble.text;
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

  const showCopy = !bubble.streaming && text.length > 0;

  return (
    <div className="flex w-full items-end justify-start">
      <div
        data-slot="floating-bot-assistant-bubble"
        data-floating-bubble-id={bubble.id}
        data-floating-glass-rect="bubble"
        data-floating-glass-radius="16"
        className={cn(
          "floating-bot-glass-island floating-bot-bubble-assistant peer group relative min-w-0 rounded-2xl text-foreground",
          pane
            ? "max-w-[min(86%,calc(100%-5.5rem))] px-3.5 py-2 text-sm leading-relaxed"
            : "max-w-[min(78%,calc(100%-5.25rem))] px-2.5 py-1.5 text-xs leading-snug",
        )}
      >
        <div className="flex items-start gap-1">
          {bubble.botMessage !== undefined ? (
            <BotEmotionDotButton
              meta={bubble.botMessage}
              expanded={inspectorOpen}
              onToggle={() => setInspectorOpen((open) => !open)}
              className={pane ? "mt-[3px] -ml-0.5" : "-ml-0.5"}
            />
          ) : null}
          <div className={cn("min-w-0 flex-1", bubble.botMessage?.final === false && "opacity-80")}>
            {text.length > 0 ? (
              <ChatMarkdown
                text={text}
                cwd={workspaceRoot ?? undefined}
                environmentId={threadRef.environmentId}
                threadRef={threadRef}
                isStreaming={bubble.streaming}
                mediaSizes={bubble.mediaSizes}
                {...(pane ? {} : { className: "floating-bot-md text-xs! leading-snug!" })}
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
          {showCopy ? (
            <span
              className={cn(
                "absolute left-full flex items-center pl-1 opacity-0 transition-opacity duration-150 motion-reduce:transition-none group-hover:opacity-100 focus-within:opacity-100",
                pane ? "bottom-1.5" : "bottom-1",
              )}
            >
              <button
                type="button"
                onClick={handleCopy}
                aria-label={copied ? gt`Copied` : gt`Copy message`}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-md border border-border/80 bg-popover/92 text-muted-foreground shadow-sm backdrop-blur-md hover:text-foreground"
              >
                {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
              </button>
            </span>
          ) : null}
        </div>
      </div>
      <BotBubbleTimestamp
        createdAt={bubble.createdAt}
        timestampFormat={timestampFormat}
        pane={pane}
        side="right"
        afterCopyButton={showCopy}
      />
    </div>
  );
}

function FloatingBotWorkingBubble() {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt`Working`}
      data-slot="floating-bot-working"
      data-floating-glass-rect="bubble"
      data-floating-glass-radius="999"
      className="floating-bot-glass-island floating-bot-bubble-assistant self-start rounded-full px-3 py-2 text-muted-foreground"
    >
      <span className="relative flex gap-1">
        <span className="size-1.5 rounded-full bg-current opacity-50" />
        <span className="size-1.5 rounded-full bg-current opacity-50" />
        <span className="size-1.5 rounded-full bg-current opacity-50" />
        <span className="absolute top-0 left-0 size-1.5 rounded-full bg-foreground motion-safe:animate-floating-bot-working" />
      </span>
    </div>
  );
}
