import type { ResponseStreamingMode } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

// List fences can open at any indentation; closers may be at most three spaces deeper.
// A backtick fence's info string cannot contain a backtick, so "```npm test``` runs" is inline code.
const MARKDOWN_FENCE_PATTERN = /^([ \t]*)(`{3,}(?![^`\r\n]*`)|~{3,})/;
const LIST_MARKER_PATTERN = /[-*+]|\d{1,9}[.)]/y;
// CommonMark blank lines contain only spaces and tabs.
const BLANK_LINE_PATTERN = /^[ \t]*$/;
// Require trailing space so partial list markers cannot match during streaming.
const LIST_ITEM_START_PATTERN = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/;
const SECTION_TITLE_PATTERN = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|\*\*(?:[^*]|\*(?!\*))+\*\*:?$)/;
// Unindented ATX headings end preceding paragraphs and lists without blank lines; bold lines do not.
const TOP_LEVEL_HEADING_PATTERN = /^#{1,6}(?:[ \t]|$)/;

// Matches LIST_ITEM_START_PATTERN on the trimmed partial line without copying it.
const PARTIAL_LIST_ITEM_START_PATTERN = /[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t][ \t\r]*[^ \t\r]/y;

interface AssistantTextScan {
  readonly text: string;
  // Start of the partial line; every line before it has been scanned.
  readonly lineStart: number;
  readonly openFence: {
    readonly marker: string;
    readonly indent: number;
    // A fence opened on a list item line ends with the item, at a line indented less than this.
    readonly minIndent: number;
  } | null;
  readonly boundary: number;
  readonly titleAwaitingContent: boolean;
}

const EMPTY_SCAN: AssistantTextScan = {
  text: "",
  lineStart: 0,
  openFence: null,
  boundary: -1,
  titleAwaitingContent: false,
};

function trimLineEnd(text: string, start: number, end: number): string {
  while (end > start) {
    const char = text.charCodeAt(end - 1);
    if (char !== 32 && char !== 9 && char !== 13) break;
    end--;
  }
  return text.slice(start, end);
}

// Skips spaces and tabs from `i`, counting columns with CommonMark's 4-column tab stops.
function skipIndent(line: string, i: number, col: number): { i: number; col: number } {
  for (; i < line.length; i++) {
    const char = line.charCodeAt(i);
    if (char === 32) col++;
    else if (char === 9) col += 4 - (col % 4);
    else break;
  }
  return { i, col };
}

const leadingIndent = (line: string) => skipIndent(line, 0, 0).col;

// A fence opened after list markers ("- ```", "1. - ~~~"); `indent` is its content column.
function matchListItemFence(line: string): { marker: string; indent: number } | null {
  let { i, col } = skipIndent(line, 0, 0);
  let matched = false;
  for (;;) {
    LIST_MARKER_PATTERN.lastIndex = i;
    const listMarker = LIST_MARKER_PATTERN.exec(line);
    if (!listMarker) break;
    const afterMarker = col + listMarker[0].length;
    ({ i, col } = skipIndent(line, i + listMarker[0].length, afterMarker));
    if (col === afterMarker || col - afterMarker > 4) return null;
    matched = true;
  }
  if (!matched) return null;
  const fence = MARKDOWN_FENCE_PATTERN.exec(line.slice(i));
  return fence ? { marker: fence[2]!, indent: col } : null;
}

// Slice equality uses V8's fast string comparison instead of startsWith's code-unit loop on growing snapshots.
function extendsPrefix(text: string, prefix: string): boolean {
  if (prefix.length === 0) return true;
  if (text.length < prefix.length) return false;
  return text.length === prefix.length ? text === prefix : text.slice(0, prefix.length) === prefix;
}

/** Scans the terminated lines of `text`, resuming after `previous` when `text` extends it. */
function advanceScan(previous: AssistantTextScan, text: string): AssistantTextScan {
  if (text === previous.text) return previous;
  const resumed = extendsPrefix(text, previous.text);
  let { openFence, boundary, lineStart, titleAwaitingContent } = resumed ? previous : EMPTY_SCAN;
  let searchFrom = resumed ? previous.text.length : 0;
  if (resumed && text.charCodeAt(searchFrom - 1) === 13 && text.charCodeAt(searchFrom) === 10) {
    if (boundary === lineStart) boundary++;
    lineStart = ++searchFrom;
  }
  let nextLf = text.indexOf("\n", searchFrom);
  let nextCr = text.indexOf("\r", searchFrom);
  for (;;) {
    let newline = nextLf === -1 ? nextCr : nextCr === -1 || nextLf < nextCr ? nextLf : nextCr;
    if (newline === -1) break;
    const line = trimLineEnd(text, lineStart, newline);
    if (text.charCodeAt(newline) === 13 && text.charCodeAt(newline + 1) === 10) newline++;
    if (
      openFence !== null &&
      openFence.minIndent > 0 &&
      line.length > 0 &&
      leadingIndent(line) < openFence.minIndent
    ) {
      openFence = null;
    }
    if (
      openFence === null &&
      lineStart > 0 &&
      !titleAwaitingContent &&
      LIST_ITEM_START_PATTERN.test(line)
    ) {
      boundary = lineStart;
    }
    const fenceMatch = MARKDOWN_FENCE_PATTERN.exec(line);
    const listFenceMatch = openFence === null && !fenceMatch ? matchListItemFence(line) : null;
    if (fenceMatch) {
      const prefix = fenceMatch[1]!;
      const indent = leadingIndent(prefix);
      const marker = fenceMatch[2]!;
      if (openFence === null) {
        openFence = { marker, indent, minIndent: 0 };
        titleAwaitingContent = false;
      } else if (
        marker[0] === openFence.marker[0] &&
        marker.length >= openFence.marker.length &&
        indent <= openFence.indent + 3 &&
        line.length === prefix.length + marker.length
      ) {
        // CommonMark: a closing fence carries no info string.
        openFence = null;
        boundary = newline + 1;
      }
    } else if (listFenceMatch) {
      openFence = {
        marker: listFenceMatch.marker,
        indent: listFenceMatch.indent,
        minIndent: listFenceMatch.indent,
      };
      titleAwaitingContent = false;
    } else if (openFence === null && BLANK_LINE_PATTERN.test(line) && lineStart > 0) {
      if (!titleAwaitingContent) {
        boundary = newline + 1;
      }
    } else if (openFence === null) {
      if (lineStart > 0 && !titleAwaitingContent && TOP_LEVEL_HEADING_PATTERN.test(line)) {
        boundary = lineStart;
      }
      titleAwaitingContent = SECTION_TITLE_PATTERN.test(line);
    }
    lineStart = newline + 1;
    searchFrom = lineStart;
    if (nextLf !== -1 && nextLf < searchFrom) nextLf = text.indexOf("\n", searchFrom);
    if (nextCr !== -1 && nextCr < searchFrom) nextCr = text.indexOf("\r", searchFrom);
  }
  return { text, lineStart, openFence, boundary, titleAwaitingContent };
}

// The partial line may still change, so its list item start is checked here, not kept in the scan.
function readyBoundary(scan: AssistantTextScan): number {
  if (scan.openFence === null && scan.lineStart > 0 && !scan.titleAwaitingContent) {
    PARTIAL_LIST_ITEM_START_PATTERN.lastIndex = scan.lineStart;
    if (PARTIAL_LIST_ITEM_START_PATTERN.test(scan.text)) return scan.lineStart;
  }
  return scan.boundary;
}

// Long enough to ride out normal gaps between chunks; short enough that text written before a
// long tool call or background wait does not look lost.
const ASSISTANT_IDLE_FLUSH_MS = 800;
// Default steady-state throttle for direct filter callers without explicit options.
const ASSISTANT_STREAM_THROTTLE_MS = 75;
// Classic paragraph-mode cadence for viewed threads after the 0ms leading-edge first word.
export const ASSISTANT_VIEWED_PARAGRAPH_THROTTLE_MS = 400;
// Background (unviewed) streaming cadence to avoid SQLite/EventSink/PubSub churn across concurrent runs.
// Opening a background thread immediately flushes held text via `takeViewerFlushes`.
export const ASSISTANT_BACKGROUND_THROTTLE_MS = 4_000;
export const ASSISTANT_BACKGROUND_IDLE_FLUSH_MS = 4_000;

export interface AssistantStreamingOptions {
  /** Minimum interval (ms) between streamed emissions on a viewed thread after the first word. */
  readonly throttleMs?: number;
  /**
   * When true, subsequent streamed updates after the 0ms first word wait for a Markdown boundary
   * (at most once per `throttleMs`) or `idleFlushMs`, restoring classic paragraph cadence.
   */
  readonly paragraphBoundariesAfterFirst?: boolean;
  /** Root thread id for this run; linked child threads stay behind paragraph boundaries. */
  readonly rootThreadId?: string;
  /** Returns whether any client is currently viewing the event's thread. */
  readonly isViewed?: (threadId: string) => boolean;
  /** Minimum interval (ms) between streamed emissions for unviewed background threads. */
  readonly backgroundThrottleMs?: number;
  /** Idle flush deadline (ms) for held snapshots on unviewed root threads. */
  readonly backgroundIdleFlushMs?: number;
}

type StreamedMessage = {
  readonly id: string;
  readonly text: string;
  readonly streaming: boolean;
};

interface StreamTrack {
  readonly text: string;
  readonly at: number;
  // Latest snapshot whose text has not all been delivered yet.
  readonly held: ProviderAdapter.ProviderAdapterV2Event | null;
  readonly dueAt: number;
  readonly scan: AssistantTextScan;
}

function streamedMessage(event: ProviderAdapter.ProviderAdapterV2Event): StreamedMessage | null {
  if (event.type === "message.updated" && event.message.role === "assistant") return event.message;
  if (
    event.type === "turn_item.updated" &&
    (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
  )
    return event.turnItem;
  return null;
}

function streamedEventThreadId(event: ProviderAdapter.ProviderAdapterV2Event): string | undefined {
  if (event.type === "message.updated") return event.message.threadId;
  if (event.type === "turn_item.updated") return event.turnItem.threadId;
  return undefined;
}

function withText(
  event: ProviderAdapter.ProviderAdapterV2Event,
  text: string,
): ProviderAdapter.ProviderAdapterV2Event {
  if (event.type === "message.updated") return { ...event, message: { ...event.message, text } };
  if (
    event.type === "turn_item.updated" &&
    (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
  )
    return { ...event, turnItem: { ...event.turnItem, text } };
  return event;
}

/**
 * Paragraph mode emits a leading-edge update as soon as non-empty streamed text arrives on a
 * viewed root thread so the first word paints immediately, then applies paragraph-boundary and
 * interval throttling (400ms for viewed threads when enabled, 4,000ms for unviewed background
 * threads) with idle and viewer-open flushes.
 */
export function makeAssistantStreamingFilter(
  mode: ResponseStreamingMode,
  idleFlushMs = ASSISTANT_IDLE_FLUSH_MS,
  options?: AssistantStreamingOptions,
) {
  const tracks = new Map<string, StreamTrack>();
  // Earliest deadline of any held snapshot, or earlier: a newer snapshot only pushes its own
  // deadline later, so the cache stays O(1) per event and is recomputed when it comes due.
  let nextDueAt: number | null = null;
  const track = (key: string, value: StreamTrack) => {
    tracks.set(key, value);
    if (value.held !== null && (nextDueAt === null || value.dueAt < nextDueAt))
      nextDueAt = value.dueAt;
  };
  // What `filter` does with `event` at `now`: the event it delivers and the track it records.
  const plan = (
    event: ProviderAdapter.ProviderAdapterV2Event,
    now: number,
  ): {
    readonly delivered: ProviderAdapter.ProviderAdapterV2Event | null;
    readonly key?: string;
    /** Recorded under `key`; null forgets the message. */
    readonly track?: StreamTrack | null;
  } => {
    if (
      event.type === "node.updated" &&
      event.node.kind === "assistant_message" &&
      event.node.status === "running"
    )
      return { delivered: null };
    const message = streamedMessage(event);
    if (!message) return { delivered: event };
    const key = `${event.type}:${message.id}`;
    if (!message.streaming) return { delivered: event, key, track: null };
    if (mode === "turn") return { delivered: null };
    const previous = tracks.get(key);
    const delivered = previous?.text ?? "";
    const hasDelivered = previous !== undefined && delivered.length > 0;
    const eventThreadId = streamedEventThreadId(event);
    const isLinkedChildThread =
      options?.rootThreadId !== undefined &&
      eventThreadId !== undefined &&
      eventThreadId !== options.rootThreadId;
    const viewed =
      options?.isViewed === undefined || eventThreadId === undefined
        ? true
        : options.isViewed(eventThreadId);
    const effectiveThrottleMs = viewed
      ? (options?.throttleMs ?? ASSISTANT_STREAM_THROTTLE_MS)
      : (options?.backgroundThrottleMs ?? ASSISTANT_BACKGROUND_THROTTLE_MS);
    // Opening a root flushes its held text at once. Opening a child has no such flush, so a
    // child's held text keeps the short idle deadline whether or not anyone is viewing it.
    const effectiveIdleFlushMs =
      viewed || isLinkedChildThread
        ? idleFlushMs
        : (options?.backgroundIdleFlushMs ?? ASSISTANT_BACKGROUND_IDLE_FLUSH_MS);
    // Always flush the very first non-empty assistant reply of a root thread at 0ms even if the
    // client's thread subscription is still in flight; subsequent unviewed chunks keep full throttle.
    const isAssistantReplyEvent =
      event.type === "message.updated" ||
      (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message");
    const isLeadingEdgeRootFirstEmission =
      !hasDelivered && !isLinkedChildThread && isAssistantReplyEvent;
    const useParagraphBoundaries =
      (!viewed && !isLeadingEdgeRootFirstEmission) ||
      (options?.paragraphBoundariesAfterFirst === true && (hasDelivered || isLinkedChildThread));
    const hold = (
      scan = previous?.scan ?? EMPTY_SCAN,
      dueAt = now + effectiveIdleFlushMs,
      at = previous?.at ?? Number.NEGATIVE_INFINITY,
    ) => ({
      delivered: null,
      key,
      track: {
        text: delivered,
        at,
        held: message.text !== delivered ? event : null,
        dueAt,
        scan,
      },
    });
    if (message.text.length === 0) return hold();
    if (!hasDelivered && message.text.trim().length === 0) return hold();
    const lastAt = previous?.at ?? Number.NEGATIVE_INFINITY;
    const hasTrackTimestamp = Number.isFinite(lastAt);
    const shouldThrottle = viewed
      ? hasDelivered && now - lastAt < effectiveThrottleMs
      : !isLeadingEdgeRootFirstEmission &&
        (!hasTrackTimestamp || now - lastAt < effectiveThrottleMs);
    if (shouldThrottle) {
      if (!viewed) {
        return hold(
          previous?.scan ?? EMPTY_SCAN,
          now + effectiveIdleFlushMs,
          hasTrackTimestamp ? lastAt : now,
        );
      }
      const dueAt = useParagraphBoundaries
        ? now + effectiveIdleFlushMs
        : Math.min(lastAt + effectiveThrottleMs, now + effectiveIdleFlushMs);
      return hold(previous?.scan ?? EMPTY_SCAN, dueAt);
    }
    if (message.text === delivered) return hold();
    const scan = advanceScan(previous?.scan ?? EMPTY_SCAN, message.text);
    const boundary = readyBoundary(scan);
    if (useParagraphBoundaries) {
      const ready = boundary === -1 ? "" : message.text.slice(0, boundary);
      // An idle delivery may already show more than the next boundary; never shrink it. A
      // provider rewrite or truncation is not a prefix and replaces it.
      if (extendsPrefix(delivered, ready)) return hold(scan);
      return {
        delivered: withText(event, ready),
        key,
        track: {
          text: ready,
          at: now,
          held: ready !== message.text ? event : null,
          dueAt: now + effectiveIdleFlushMs,
          scan,
        },
      };
    }
    // Emit immediately for leading-edge first word and active streaming; only hold back an
    // unfinished code fence when a clean Markdown boundary before it has not yet been shown.
    const ready =
      scan.openFence !== null && boundary > delivered.length
        ? message.text.slice(0, boundary)
        : message.text;
    if (ready === delivered) return hold(scan);
    return {
      delivered: withText(event, ready),
      key,
      track: {
        text: ready,
        at: now,
        held: ready !== message.text ? event : null,
        dueAt: now + effectiveIdleFlushMs,
        scan,
      },
    };
  };
  return {
    filter(
      event: ProviderAdapter.ProviderAdapterV2Event,
      now: number,
    ): ProviderAdapter.ProviderAdapterV2Event | null {
      const { delivered, key, track: next } = plan(event, now);
      if (key !== undefined && next !== undefined) {
        if (next === null) tracks.delete(key);
        else track(key, next);
      }
      return delivered;
    },
    /** Whether `filter` would deliver nothing for `event` at `now`. Records nothing. */
    holds: (event: ProviderAdapter.ProviderAdapterV2Event, now: number): boolean =>
      plan(event, now).delivered === null,
    nextIdleFlushAt: (): number | null => nextDueAt,
    /** Whether any snapshot for `threadId` is currently held back. */
    hasHeldForThread(threadId: string): boolean {
      for (const current of tracks.values()) {
        if (current.held !== null && streamedEventThreadId(current.held) === threadId) {
          return true;
        }
      }
      return false;
    },
    /** Returns the held snapshots due by `now` and counts them as delivered. */
    takeIdleFlushes(now: number): ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> {
      const due: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      nextDueAt = null;
      for (const [key, current] of tracks) {
        const event = current.held;
        if (event === null) continue;
        if (current.dueAt > now) {
          if (nextDueAt === null || current.dueAt < nextDueAt) nextDueAt = current.dueAt;
          continue;
        }
        due.push(event);
        tracks.set(key, {
          text: streamedMessage(event)?.text ?? current.text,
          at: now,
          held: null,
          dueAt: now,
          scan: current.scan,
        });
      }
      return due;
    },
    /**
     * Promptly flushes held snapshots for `threadId` when a client begins viewing it, so text
     * held behind the background streaming cadence appears without waiting for the next tick.
     */
    takeViewerFlushes(
      now: number,
      threadId: string,
    ): ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> {
      const due: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      let recomputeDueAt = false;
      for (const [key, current] of tracks) {
        const event = current.held;
        if (event === null) continue;
        if (streamedEventThreadId(event) !== threadId) continue;
        const message = streamedMessage(event);
        if (message === null || message.text === current.text) continue;
        const scan = advanceScan(current.scan, message.text);
        const boundary = readyBoundary(scan);
        const ready =
          scan.openFence !== null && boundary > current.text.length
            ? message.text.slice(0, boundary)
            : message.text;
        if (ready === current.text) continue;
        due.push(withText(event, ready));
        const stillHeld = ready !== message.text ? event : null;
        tracks.set(key, {
          text: ready,
          at: now,
          held: stillHeld,
          dueAt: stillHeld !== null ? now + idleFlushMs : now,
          scan,
        });
        recomputeDueAt = true;
      }
      if (recomputeDueAt) {
        nextDueAt = null;
        for (const current of tracks.values()) {
          if (current.held !== null && (nextDueAt === null || current.dueAt < nextDueAt)) {
            nextDueAt = current.dueAt;
          }
        }
      }
      return due;
    },
  };
}
