import type { ResponseStreamingMode } from "@t3tools/contracts/settings";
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
// ATX headings interrupt paragraphs and GFM tables even when the title contains pipes.
const ATX_HEADING_PATTERN = /^ {0,3}#{1,6}(?:[ \t]|$)/;
// Unindented ATX headings end preceding paragraphs and lists without blank lines; bold lines do not.
const TOP_LEVEL_HEADING_PATTERN = /^#{1,6}(?:[ \t]|$)/;
// Disjoint character classes around `-+` keep delimiter-cell matching strictly linear-time.
const TABLE_DELIMITER_CELL_PATTERN = /^[ \t]*:?-+:?[ \t]*$/;
const BLOCKQUOTE_LINE_PATTERN = /^ {0,3}>/;
const BLOCKQUOTE_PREFIX_PATTERN = /^ {0,3}>[ \t]?/;
const BLOCKQUOTE_CONTENT_PATTERN = /^ {0,3}>[ \t]*\S/;
const ALERT_HEADER_PATTERN = /^ {0,3}>[ \t]*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i;

// Matches LIST_ITEM_START_PATTERN on the trimmed partial line without copying it.
const PARTIAL_LIST_ITEM_START_PATTERN = /[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t][ \t\r]*[^ \t\r]/y;

type TableScanState = "none" | "header" | "body" | "quote-header" | "quote-body";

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
  readonly tableState: TableScanState;
}

const EMPTY_SCAN: AssistantTextScan = {
  text: "",
  lineStart: 0,
  openFence: null,
  boundary: -1,
  titleAwaitingContent: false,
  tableState: "none",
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

// Matches GFM table delimiter rows in linear time (requiring a pipe so thematic breaks `---` never match).
function isTableSeparatorLine(line: string): boolean {
  let start = 0;
  while (start < 3 && start < line.length && line.charCodeAt(start) === 32) start++;
  if (start >= line.length || line.charCodeAt(start) === 32 || line.charCodeAt(start) === 9) {
    return false;
  }
  let end = line.length;
  let hasPipe = false;
  if (line.charCodeAt(start) === 124) {
    hasPipe = true;
    start++;
  }
  if (end > start && line.charCodeAt(end - 1) === 124) {
    hasPipe = true;
    end--;
  }
  if (start >= end) return false;
  let cellStart = start;
  for (let i = start; i <= end; i++) {
    if (i < end && line.charCodeAt(i) !== 124) continue;
    if (i < end) hasPipe = true;
    if (!TABLE_DELIMITER_CELL_PATTERN.test(line.slice(cellStart, i))) return false;
    cellStart = i + 1;
  }
  return hasPipe;
}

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
export function extendsPrefix(text: string, prefix: string): boolean {
  if (prefix.length === 0) return true;
  if (text.length < prefix.length) return false;
  return text.length === prefix.length ? text === prefix : text.slice(0, prefix.length) === prefix;
}

/** Scans the terminated lines of `text`, resuming after `previous` when `text` extends it. */
function advanceScan(previous: AssistantTextScan, text: string): AssistantTextScan {
  if (text === previous.text) return previous;
  const resumed = extendsPrefix(text, previous.text);
  let { openFence, boundary, lineStart, titleAwaitingContent, tableState } = resumed
    ? previous
    : EMPTY_SCAN;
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
      tableState = "none";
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
      } else {
        boundary = newline + 1;
      }
    } else if (listFenceMatch) {
      openFence = {
        marker: listFenceMatch.marker,
        indent: listFenceMatch.indent,
        minIndent: listFenceMatch.indent,
      };
      titleAwaitingContent = false;
      tableState = "none";
    } else if (openFence !== null) {
      // Complete lines inside an open fence stream cleanly without exposing partial tokens or partial closers.
      boundary = newline + 1;
    } else if (BLANK_LINE_PATTERN.test(line) && lineStart > 0) {
      tableState = "none";
      if (!titleAwaitingContent) {
        boundary = newline + 1;
      }
    } else if (ATX_HEADING_PATTERN.test(line)) {
      tableState = "none";
      if (lineStart > 0 && !titleAwaitingContent && TOP_LEVEL_HEADING_PATTERN.test(line)) {
        boundary = lineStart;
      }
      titleAwaitingContent = true;
    } else if (BLOCKQUOTE_LINE_PATTERN.test(line)) {
      const quoteLine = line.replace(BLOCKQUOTE_PREFIX_PATTERN, "");
      if (ALERT_HEADER_PATTERN.test(line)) {
        tableState = "none";
        titleAwaitingContent = true;
      } else if (tableState === "quote-body" && quoteLine.includes("|")) {
        boundary = newline + 1;
        titleAwaitingContent = false;
      } else if (tableState === "quote-header" && isTableSeparatorLine(quoteLine)) {
        tableState = "quote-body";
        titleAwaitingContent = false;
      } else if (quoteLine.includes("|")) {
        tableState = "quote-header";
        titleAwaitingContent = false;
      } else {
        tableState = "none";
        if (!titleAwaitingContent || BLOCKQUOTE_CONTENT_PATTERN.test(line)) {
          boundary = newline + 1;
          titleAwaitingContent = false;
        }
      }
    } else if (LIST_ITEM_START_PATTERN.test(line)) {
      tableState = "none";
      titleAwaitingContent = false;
    } else if (tableState === "body" && line.includes("|")) {
      boundary = newline + 1;
      titleAwaitingContent = false;
    } else if (tableState === "header" && isTableSeparatorLine(line)) {
      tableState = "body";
      titleAwaitingContent = false;
    } else {
      tableState = line.includes("|") ? "header" : "none";
      titleAwaitingContent = SECTION_TITLE_PATTERN.test(line);
    }
    lineStart = newline + 1;
    searchFrom = lineStart;
    if (nextLf !== -1 && nextLf < searchFrom) nextLf = text.indexOf("\n", searchFrom);
    if (nextCr !== -1 && nextCr < searchFrom) nextCr = text.indexOf("\r", searchFrom);
  }
  return { text, lineStart, openFence, boundary, titleAwaitingContent, tableState };
}

// The partial line may still change, so its list item start is checked here, not kept in the scan.
function readyBoundary(scan: AssistantTextScan): number {
  if (scan.openFence === null && scan.lineStart > 0 && !scan.titleAwaitingContent) {
    PARTIAL_LIST_ITEM_START_PATTERN.lastIndex = scan.lineStart;
    if (PARTIAL_LIST_ITEM_START_PATTERN.test(scan.text)) return scan.lineStart;
  }
  return scan.boundary;
}

// Caps boundary deliveries per second so persistence and renders stay smooth without token churn.
const ASSISTANT_THROTTLE_MS = 200;
// Short enough that long single-paragraph prose, reasoning, and partial lines stay responsive
// without stalling; long enough to coalesce fast bursts and avoid per-token writes.
const ASSISTANT_IDLE_FLUSH_MS = 400;

type StreamedMessage = {
  readonly id: string;
  readonly text: string;
  readonly streaming: boolean;
};

interface StreamTrack {
  readonly text: string;
  readonly at: number;
  // Latest snapshot whose text has not all been delivered yet.
  readonly held: ProviderAdapter.ProviderAdapterEvent | null;
  readonly dueAt: number;
  readonly scan: AssistantTextScan;
}

function streamedMessage(event: ProviderAdapter.ProviderAdapterEvent): StreamedMessage | null {
  if (event.type === "message.updated" && event.message.role === "assistant") return event.message;
  if (
    event.type === "turn_item.updated" &&
    (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
  )
    return event.turnItem;
  return null;
}

function withText(
  event: ProviderAdapter.ProviderAdapterEvent,
  text: string,
): ProviderAdapter.ProviderAdapterEvent {
  if (event.type === "message.updated") return { ...event, message: { ...event.message, text } };
  if (
    event.type === "turn_item.updated" &&
    (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
  )
    return { ...event, turnItem: { ...event.turnItem, text } };
  return event;
}

// Well above any real marker, so a long reply is never trimmed or matched on each snapshot.
const BROWSER_COMPLETE_MAX_LENGTH = 1_000;
const BROWSER_COMPLETE_START = '::browser-complete{title="';
const BROWSER_COMPLETE_PATTERN = /^::browser-complete\{title="(?:[^"\\\n]|\\.)*"\}$/;
const PARTIAL_BROWSER_COMPLETE_PATTERN =
  /^::browser-complete\{title="(?:[^"\\\n]|\\.)*(?:"\}?|\\)?$/;

// OpenAI's Computer Use plugin has agents send this as a whole message after each stretch of
// work. It signals the client that the activity ended and is not part of the reply.
function isBrowserComplete({ text, streaming }: StreamedMessage): boolean {
  if (text.length > BROWSER_COMPLETE_MAX_LENGTH) return false;
  const line = text.trim();
  if (!streaming) return BROWSER_COMPLETE_PATTERN.test(line);
  if (line === "") return false;
  return BROWSER_COMPLETE_START.startsWith(line) || PARTIAL_BROWSER_COMPLETE_PATTERN.test(line);
}

/**
 * Paragraph mode delivers streamed text at Markdown boundaries (paragraphs, list items, headings,
 * completed fence lines, table rows, and blockquote lines) at most every `throttleMs`, flushing
 * held snapshots whole once their first pending deadline (`idleFlushMs`) comes due.
 */
export function makeAssistantStreamingFilter(
  mode: ResponseStreamingMode,
  idleFlushMs = ASSISTANT_IDLE_FLUSH_MS,
  throttleMs = ASSISTANT_THROTTLE_MS,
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
    event: ProviderAdapter.ProviderAdapterEvent,
    now: number,
  ): {
    readonly delivered: ProviderAdapter.ProviderAdapterEvent | null;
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
    if (isBrowserComplete(message)) return { delivered: null, key, track: null };
    if (!message.streaming) return { delivered: event, key, track: null };
    if (mode === "turn") return { delivered: null };
    const previous = tracks.get(key);
    const delivered = previous?.text ?? "";
    const previousHeldText = previous?.held ? streamedMessage(previous.held)?.text : undefined;
    const hold = (scan = previous?.scan ?? EMPTY_SCAN) => ({
      delivered: null,
      key,
      track: {
        text: delivered,
        at: previous?.at ?? Number.NEGATIVE_INFINITY,
        held: message.text !== delivered ? event : null,
        // Continuously growing text without a boundary (long prose, partial code lines,
        // reasoning) may never pause. Keep the first pending deadline while replacing the
        // snapshot it will deliver; a rewrite or truncation starts a fresh deadline.
        dueAt:
          previousHeldText !== undefined && extendsPrefix(message.text, previousHeldText)
            ? previous!.dueAt
            : now + idleFlushMs,
        scan,
      },
    });
    if (previous && now - previous.at < throttleMs) return hold();
    const scan = advanceScan(previous?.scan ?? EMPTY_SCAN, message.text);
    const boundary = readyBoundary(scan);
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
        dueAt: now + idleFlushMs,
        scan,
      },
    };
  };
  return {
    filter(
      event: ProviderAdapter.ProviderAdapterEvent,
      now: number,
    ): ProviderAdapter.ProviderAdapterEvent | null {
      const { delivered, key, track: next } = plan(event, now);
      if (key !== undefined && next !== undefined) {
        if (next === null) tracks.delete(key);
        else track(key, next);
      }
      return delivered;
    },
    /** Whether `filter` would deliver nothing for `event` at `now`. Records nothing. */
    holds: (event: ProviderAdapter.ProviderAdapterEvent, now: number): boolean =>
      plan(event, now).delivered === null,
    nextIdleFlushAt: (): number | null => nextDueAt,
    /** Returns the held snapshots due by `now` and counts them as delivered. */
    takeIdleFlushes(now: number): ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> {
      const due: Array<ProviderAdapter.ProviderAdapterEvent> = [];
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
  };
}
