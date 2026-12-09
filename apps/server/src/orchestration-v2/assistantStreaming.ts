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
// Upper bound on how long continuous chunks (e.g. Cursor / Antigravity streaming at ~50-150ms
// without a blank line) can be held before flushing to the client. Prevents starvation where
// every new chunk pushes `now + idleFlushMs` forward until the entire turn finishes.
const ASSISTANT_MAX_HOLD_MS = 1_200;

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
  // Wall-clock timestamp when undelivered text first started being held (never pushed forward).
  readonly heldSince: number | null;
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
 * Paragraph mode delivers streamed text at Markdown boundaries, at most every 400ms. A snapshot
 * held back that way is delivered whole once its message has been idle for `idleFlushMs`, or once
 * continuous streaming has been held for `maxHoldMs` (preventing starvation on providers that emit
 * chunks faster than `idleFlushMs` without paragraph breaks).
 */
export function makeAssistantStreamingFilter(
  mode: ResponseStreamingMode,
  idleFlushMs = ASSISTANT_IDLE_FLUSH_MS,
  maxHoldMs = ASSISTANT_MAX_HOLD_MS,
) {
  const tracks = new Map<string, StreamTrack>();
  // Earliest deadline of any held snapshot, or earlier: a newer snapshot only pushes its own
  // deadline later, so the cache stays O(1) per event and is recomputed when it comes due.
  let nextDueAt: number | null = null;
  const recomputeNextDueAt = () => {
    nextDueAt = null;
    for (const current of tracks.values()) {
      if (current.held !== null && (nextDueAt === null || current.dueAt < nextDueAt)) {
        nextDueAt = current.dueAt;
      }
    }
  };
  const track = (key: string, value: StreamTrack) => {
    tracks.set(key, value);
    if (value.held !== null) {
      if (nextDueAt === null || value.dueAt < nextDueAt) nextDueAt = value.dueAt;
    } else if (nextDueAt !== null) {
      recomputeNextDueAt();
    }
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
      return maxHoldMs === 0 && mode !== "turn" ? { delivered: event } : { delivered: null };
    const message = streamedMessage(event);
    if (!message) return { delivered: event };
    const key = `${event.type}:${message.id}`;
    if (!message.streaming) return { delivered: event, key, track: null };
    if (mode === "turn") return { delivered: null };
    const previous = tracks.get(key);
    const delivered = previous?.text ?? "";
    if (maxHoldMs === 0) {
      if (message.text === delivered) return { delivered: null };
      const scan = advanceScan(previous?.scan ?? EMPTY_SCAN, message.text);
      return {
        delivered: event,
        key,
        track: {
          text: message.text,
          at: now,
          held: null,
          heldSince: null,
          dueAt: now,
          scan,
        },
      };
    }
    const hold = (scan = previous?.scan ?? EMPTY_SCAN) => {
      const hasHeld = message.text !== delivered;
      const heldSince = hasHeld ? (previous?.heldSince ?? now) : null;
      const dueAt =
        heldSince === null ? now : Math.min(now + idleFlushMs, heldSince + maxHoldMs);
      return {
        delivered: null,
        key,
        track: {
          text: delivered,
          at: previous?.at ?? Number.NEGATIVE_INFINITY,
          held: hasHeld ? event : null,
          heldSince,
          dueAt,
          scan,
        },
      };
    };
    const scan = advanceScan(previous?.scan ?? EMPTY_SCAN, message.text);
    // If continuous chunks have been held past `maxHoldMs` without a paragraph break,
    // flush the accumulated text now so the user sees progress immediately.
    if (
      message.text !== delivered &&
      previous?.heldSince !== null &&
      previous?.heldSince !== undefined &&
      now - previous.heldSince >= maxHoldMs
    ) {
      return {
        delivered: withText(event, message.text),
        key,
        track: {
          text: message.text,
          at: now,
          held: null,
          heldSince: null,
          dueAt: now,
          scan,
        },
      };
    }
    if (previous && now - previous.at < 400) return hold();
    const boundary = readyBoundary(scan);
    const ready = boundary === -1 ? "" : message.text.slice(0, boundary);
    // An idle delivery may already show more than the next boundary; never shrink it. A
    // provider rewrite or truncation is not a prefix and replaces it.
    if (extendsPrefix(delivered, ready)) return hold(scan);
    const hasRemainder = ready !== message.text;
    return {
      delivered: withText(event, ready),
      key,
      track: {
        text: ready,
        at: now,
        held: hasRemainder ? event : null,
        heldSince: hasRemainder ? now : null,
        dueAt: hasRemainder ? Math.min(now + idleFlushMs, now + maxHoldMs) : now,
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
        if (next === null) {
          tracks.delete(key);
          if (nextDueAt !== null) recomputeNextDueAt();
        } else {
          track(key, next);
        }
      }
      return delivered;
    },
    /** Whether `filter` would deliver nothing for `event` at `now`. Records nothing. */
    holds: (event: ProviderAdapter.ProviderAdapterV2Event, now: number): boolean =>
      plan(event, now).delivered === null,
    nextIdleFlushAt: (): number | null => nextDueAt,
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
          heldSince: null,
          dueAt: now,
          scan: current.scan,
        });
      }
      return due;
    },
  };
}
