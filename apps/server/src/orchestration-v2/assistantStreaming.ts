import type { ThreadId } from "@t3tools/contracts/baseSchemas";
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
// ATX headings interrupt paragraphs, containers, and GFM tables.
const ATX_HEADING_PATTERN = /^ {0,3}#{1,6}(?:[ \t]|$)/;
// Unindented ATX headings end preceding paragraphs and lists without blank lines; bold lines do not.
const TOP_LEVEL_HEADING_PATTERN = /^#{1,6}(?:[ \t]|$)/;
// Disjoint character classes around `-+` keep delimiter-cell matching strictly linear-time.
const TABLE_DELIMITER_CELL_PATTERN = /^[ \t]*:?-+:?[ \t]*$/;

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
  readonly table: "none" | "header" | "body";
  readonly tableColumns: number;
  // True while a blockquote or list item has an open paragraph that absorbs lazy continuations.
  readonly inContainerParagraph: boolean;
  // Stack of open list item content columns; loose lists stay open across blank lines until dedent.
  readonly listIndents: readonly number[];
}

const EMPTY_LIST_INDENTS: readonly number[] = [];

const EMPTY_SCAN: AssistantTextScan = {
  text: "",
  lineStart: 0,
  openFence: null,
  boundary: -1,
  titleAwaitingContent: false,
  table: "none",
  tableColumns: 0,
  inContainerParagraph: false,
  listIndents: EMPTY_LIST_INDENTS,
};

function pruneListIndents(stack: readonly number[], indent: number): readonly number[] {
  let len = stack.length;
  while (len > 0 && stack[len - 1]! > indent) len--;
  return len === stack.length ? stack : len === 0 ? EMPTY_LIST_INDENTS : stack.slice(0, len);
}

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

// Returns -1 when `line[start..]` is a CommonMark thematic break, else the first mismatch index.
function thematicBreakMismatchIndex(line: string, start: number): number {
  if (start >= line.length) return start;
  const marker = line.charCodeAt(start);
  if (marker !== 45 /* - */ && marker !== 42 /* * */ && marker !== 95 /* _ */) return start;
  let count = 0;
  for (let i = start; i < line.length; i++) {
    const char = line.charCodeAt(i);
    if (char === marker) count++;
    else if (char !== 32 && char !== 9) return i;
  }
  return count >= 3 ? -1 : line.length;
}

// Counts GFM table header columns on a right-trimmed line, requiring at least one unescaped pipe.
// Returns 0 when `line` cannot start a standalone GFM table header.
function tableHeaderColumns(line: string): number {
  const { i: leadingEnd, col } = skipIndent(line, 0, 0);
  if (col >= 4 || leadingEnd >= line.length) return 0;
  let start = leadingEnd;
  let end = line.length;
  let hasLeadingPipe = false;
  let hasTrailingPipe = false;
  if (line.charCodeAt(start) === 124) {
    hasLeadingPipe = true;
    start++;
  }
  if (end > start && line.charCodeAt(end - 1) === 124) {
    let slashes = 0;
    while (end - 1 - slashes > start && line.charCodeAt(end - 2 - slashes) === 92) slashes++;
    if (slashes % 2 === 0) {
      hasTrailingPipe = true;
      end--;
    }
  }
  if (start >= end) return hasLeadingPipe && hasTrailingPipe ? 1 : 0;
  let innerPipes = 0;
  let slashes = 0;
  for (let i = start; i < end; i++) {
    const char = line.charCodeAt(i);
    if (char === 92) {
      slashes++;
    } else {
      if (char === 124 && slashes % 2 === 0) innerPipes++;
      slashes = 0;
    }
  }
  return hasLeadingPipe || hasTrailingPipe || innerPipes > 0 ? innerPipes + 1 : 0;
}

// Validates a GFM table delimiter row in linear time and returns its column count (0 if invalid).
// Requires at least one pipe so thematic breaks (`---`) never match.
function tableDelimiterColumns(line: string): number {
  const { i: leadingEnd, col } = skipIndent(line, 0, 0);
  if (col >= 4 || leadingEnd >= line.length) return 0;
  let start = leadingEnd;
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
  if (start >= end) return 0;
  let cells = 0;
  let cellStart = start;
  for (let i = start; i <= end; i++) {
    if (i < end && line.charCodeAt(i) !== 124) continue;
    if (i < end) hasPipe = true;
    if (!TABLE_DELIMITER_CELL_PATTERN.test(line.slice(cellStart, i))) return 0;
    cells++;
    cellStart = i + 1;
  }
  return hasPipe ? cells : 0;
}

// Strips leading CommonMark container markers (`>` and list markers) to detect whether
// `line` opens or continues a blockquote/list paragraph that absorbs lazy continuations.
function parseContainerLine(
  line: string,
  openListIndents: readonly number[],
): { readonly opensParagraph: boolean; readonly listIndents: readonly number[] } | null {
  let { i, col } = skipIndent(line, 0, 0);
  const activeIndent =
    openListIndents.length > 0 ? openListIndents[openListIndents.length - 1]! : 0;
  if (col > activeIndent + 3 || i >= line.length) return null;
  let matched = false;
  let sawBlockquote = false;
  let mutatedListIndents: number[] | null = null;
  let thematicFailIdx = -1;
  const pushListIndent = (markerCol: number, contentIndent: number) => {
    if (sawBlockquote) return;
    mutatedListIndents ??= [...openListIndents];
    while (
      mutatedListIndents.length > 0 &&
      mutatedListIndents[mutatedListIndents.length - 1]! > markerCol
    ) {
      mutatedListIndents.pop();
    }
    mutatedListIndents.push(contentIndent);
  };
  const currentListIndents = () => mutatedListIndents ?? openListIndents;
  for (;;) {
    if (line.charCodeAt(i) === 62 /* > */) {
      matched = true;
      sawBlockquote = true;
      i++;
      col++;
      if (i < line.length) {
        const next = line.charCodeAt(i);
        if (next === 32) {
          i++;
          col++;
        } else if (next === 9) {
          col += 4 - (col % 4);
          i++;
        }
      }
      const inner = skipIndent(line, i, col);
      if (inner.col - col >= 4) return { opensParagraph: false, listIndents: currentListIndents() };
      i = inner.i;
      col = inner.col;
      if (i >= line.length) return { opensParagraph: false, listIndents: currentListIndents() };
      continue;
    }
    if (i > thematicFailIdx) {
      const mismatch = thematicBreakMismatchIndex(line, i);
      if (mismatch === -1) {
        return matched ? { opensParagraph: false, listIndents: currentListIndents() } : null;
      }
      thematicFailIdx = mismatch;
    }
    LIST_MARKER_PATTERN.lastIndex = i;
    const listMarker = LIST_MARKER_PATTERN.exec(line);
    if (!listMarker) break;
    const afterMarkerIdx = i + listMarker[0].length;
    const afterMarkerCol = col + listMarker[0].length;
    if (afterMarkerIdx === line.length) {
      pushListIndent(col, afterMarkerCol + 1);
      return { opensParagraph: false, listIndents: currentListIndents() };
    }
    const sep = line.charCodeAt(afterMarkerIdx);
    if (sep !== 32 && sep !== 9) break;
    matched = true;
    const next = skipIndent(line, afterMarkerIdx, afterMarkerCol);
    const itemContentIndent = next.col - afterMarkerCol > 4 ? afterMarkerCol + 1 : next.col;
    pushListIndent(col, itemContentIndent);
    if (next.col - afterMarkerCol > 4) {
      return { opensParagraph: false, listIndents: currentListIndents() };
    }
    i = next.i;
    col = next.col;
    if (i >= line.length) return { opensParagraph: false, listIndents: currentListIndents() };
  }
  if (!matched) return null;
  const rest = line.slice(i);
  const opensParagraph = !ATX_HEADING_PATTERN.test(rest) && !MARKDOWN_FENCE_PATTERN.test(rest);
  return { opensParagraph, listIndents: currentListIndents() };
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
  let {
    openFence,
    boundary,
    lineStart,
    titleAwaitingContent,
    table,
    tableColumns,
    inContainerParagraph,
    listIndents,
  } = resumed ? previous : EMPTY_SCAN;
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
    if (fenceMatch || listFenceMatch) {
      table = "none";
      tableColumns = 0;
    }
    if (fenceMatch) {
      const prefix = fenceMatch[1]!;
      const indent = leadingIndent(prefix);
      const marker = fenceMatch[2]!;
      if (openFence === null) {
        openFence = { marker, indent, minIndent: 0 };
        titleAwaitingContent = false;
        inContainerParagraph = false;
        listIndents = pruneListIndents(listIndents, indent);
      } else if (
        marker[0] === openFence.marker[0] &&
        marker.length >= openFence.marker.length &&
        indent <= openFence.indent + 3 &&
        line.length === prefix.length + marker.length
      ) {
        // CommonMark: a closing fence carries no info string.
        openFence = null;
        boundary = newline + 1;
        inContainerParagraph = false;
        listIndents = pruneListIndents(listIndents, indent);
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
      inContainerParagraph = false;
      const pruned = pruneListIndents(listIndents, leadingIndent(line));
      listIndents = [...pruned, listFenceMatch.indent];
    } else if (openFence !== null) {
      boundary = newline + 1;
    } else if (BLANK_LINE_PATTERN.test(line)) {
      table = "none";
      tableColumns = 0;
      inContainerParagraph = false;
      if (lineStart > 0 && !titleAwaitingContent) {
        boundary = newline + 1;
      }
    } else {
      const { i: startIdx, col: indent } = skipIndent(line, 0, 0);
      const prunedListIndents = pruneListIndents(listIndents, indent);
      if (!inContainerParagraph) {
        listIndents = prunedListIndents;
      }
      const activeListIndent =
        prunedListIndents.length > 0 ? prunedListIndents[prunedListIndents.length - 1]! : null;
      const baseIndent = activeListIndent ?? 0;
      const isHeading =
        indent < baseIndent + 4 && TOP_LEVEL_HEADING_PATTERN.test(line.slice(startIdx));
      const isThematicBreak =
        indent < baseIndent + 4 && thematicBreakMismatchIndex(line, startIdx) === -1;
      const container =
        isHeading || isThematicBreak ? null : parseContainerLine(line, prunedListIndents);
      if (isHeading) {
        table = "none";
        tableColumns = 0;
        inContainerParagraph = false;
        listIndents = prunedListIndents;
        if (lineStart > 0 && !titleAwaitingContent && TOP_LEVEL_HEADING_PATTERN.test(line)) {
          boundary = lineStart;
        }
        titleAwaitingContent = true;
      } else if (isThematicBreak) {
        table = "none";
        tableColumns = 0;
        inContainerParagraph = false;
        listIndents = prunedListIndents;
        titleAwaitingContent = false;
      } else if (container !== null) {
        table = "none";
        tableColumns = 0;
        inContainerParagraph = container.opensParagraph;
        listIndents = container.listIndents;
        titleAwaitingContent = false;
      } else if (inContainerParagraph) {
        table = "none";
        tableColumns = 0;
        titleAwaitingContent = false;
      } else if (activeListIndent !== null) {
        // Inside an open loose list after a blank line, 0..3 spaces past the active list's
        // content column starts a paragraph (4+ spaces is an indented code block).
        table = "none";
        tableColumns = 0;
        inContainerParagraph = indent < activeListIndent + 4;
        titleAwaitingContent = false;
      } else if (table === "body" && indent < 4 && line.includes("|")) {
        boundary = newline + 1;
      } else if (table === "header" && tableDelimiterColumns(line) === tableColumns) {
        table = "body";
        tableColumns = 0;
        titleAwaitingContent = false;
      } else {
        const columns = tableHeaderColumns(line);
        table = columns > 0 ? "header" : "none";
        tableColumns = columns;
        titleAwaitingContent = SECTION_TITLE_PATTERN.test(line);
      }
    }
    lineStart = newline + 1;
    searchFrom = lineStart;
    if (nextLf !== -1 && nextLf < searchFrom) nextLf = text.indexOf("\n", searchFrom);
    if (nextCr !== -1 && nextCr < searchFrom) nextCr = text.indexOf("\r", searchFrom);
  }
  return {
    text,
    lineStart,
    openFence,
    boundary,
    titleAwaitingContent,
    table,
    tableColumns,
    inContainerParagraph,
    listIndents,
  };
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

export function streamedThreadId(event: ProviderAdapter.ProviderAdapterEvent): ThreadId | null {
  if (event.type === "message.updated") return event.message.threadId;
  if (event.type === "turn_item.updated") return event.turnItem.threadId;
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
 * Paragraph mode delivers streamed text at Markdown boundaries, including finished code lines and
 * table rows, at most every 400ms. A snapshot held back that way is delivered whole once its
 * message has been idle for `idleFlushMs`, so a provider that pauses mid-turn still shows
 * everything it wrote.
 */
export function makeAssistantStreamingFilter(
  mode: ResponseStreamingMode,
  idleFlushMs = ASSISTANT_IDLE_FLUSH_MS,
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
    const hold = (scan = previous?.scan ?? EMPTY_SCAN) => ({
      delivered: null,
      key,
      track: {
        text: delivered,
        at: previous?.at ?? Number.NEGATIVE_INFINITY,
        held: message.text !== delivered ? event : null,
        // Continuous reasoning may never pause or reach a paragraph break. Keep the first
        // pending deadline while replacing the snapshot it will deliver.
        dueAt:
          event.type === "turn_item.updated" &&
          event.turnItem.type === "reasoning" &&
          previous?.held
            ? previous.dueAt
            : now + idleFlushMs,
        scan,
      },
    });
    if (previous && now - previous.at < 400) return hold();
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
  const takeHeld = (
    now: number,
    isReleased: (event: ProviderAdapter.ProviderAdapterEvent, dueAt: number) => boolean,
  ): ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> => {
    const released: Array<ProviderAdapter.ProviderAdapterEvent> = [];
    if (nextDueAt === null) return released;
    nextDueAt = null;
    for (const [key, current] of tracks) {
      const event = current.held;
      if (event === null) continue;
      if (!isReleased(event, current.dueAt)) {
        if (nextDueAt === null || current.dueAt < nextDueAt) nextDueAt = current.dueAt;
        continue;
      }
      released.push(event);
      tracks.set(key, {
        text: streamedMessage(event)?.text ?? current.text,
        at: now,
        held: null,
        dueAt: now,
        scan: current.scan,
      });
    }
    return released;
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
    takeIdleFlushes: (now: number) => takeHeld(now, (_, dueAt) => dueAt <= now),
    /** Returns everything held for `threadId`, due or not, and counts it as delivered. */
    takeThread: (threadId: ThreadId, now: number) =>
      takeHeld(now, (event) => streamedThreadId(event) === threadId),
  };
}
