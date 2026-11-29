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

// Whether the partial line starts a list item, as LIST_ITEM_START_PATTERN followed by content
// would say: indentation, a marker, a space or tab, then anything else. Read one character at a
// time as the line grows, so a long line is never read again. 0 is indentation, 1 to 9 that many
// digits of an ordered marker.
const PARTIAL_AFTER_MARKER = 10;
const PARTIAL_AFTER_SPACE = 11;
const PARTIAL_LIST_ITEM = 12;
const PARTIAL_NOT_LIST_ITEM = 13;

function advancePartialLine(state: number, text: string, from: number): number {
  for (let i = from; i < text.length && state < PARTIAL_LIST_ITEM; i++) {
    const char = text.charCodeAt(i);
    const blank = char === 32 || char === 9;
    const digit = char >= 48 && char <= 57;
    if (state === 0) {
      if (blank) continue;
      state =
        char === 45 || char === 42 || char === 43
          ? PARTIAL_AFTER_MARKER
          : digit
            ? 1
            : PARTIAL_NOT_LIST_ITEM;
    } else if (state < PARTIAL_AFTER_MARKER) {
      state =
        digit && state < 9
          ? state + 1
          : char === 46 || char === 41
            ? PARTIAL_AFTER_MARKER
            : PARTIAL_NOT_LIST_ITEM;
    } else if (state === PARTIAL_AFTER_MARKER) {
      state = blank ? PARTIAL_AFTER_SPACE : PARTIAL_NOT_LIST_ITEM;
    } else if (!blank) {
      state = PARTIAL_LIST_ITEM;
    }
  }
  return state;
}

interface AssistantTextScan {
  // The scanned snapshot, kept only to compare a later one with. Scanning never reads it: a
  // streamed snapshot is a concatenation, and reading one copies all of it.
  readonly text: string;
  // Start of the partial line; every line before it has been scanned.
  readonly lineStart: number;
  // The partial line, appended to and left unread until its line ends.
  readonly partial: string;
  readonly partialLine: number;
  // The text ends in a carriage return, which a line feed at the start of the next text joins.
  readonly endsWithCr: boolean;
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
  partial: "",
  partialLine: 0,
  endsWithCr: false,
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

/** Scans the terminated lines of `text`, resuming after `previous` when `text` extends it. */
function advanceScan(previous: AssistantTextScan, text: string): AssistantTextScan {
  return text.startsWith(previous.text)
    ? appendToScan(previous, text, text.slice(previous.text.length))
    : appendToScan(EMPTY_SCAN, text, text);
}

/** Scans `appended`, the text that turns the snapshot `previous` covers into `snapshot`. */
function appendToScan(
  previous: AssistantTextScan,
  snapshot: string,
  appended: string,
): AssistantTextScan {
  let { openFence, boundary, titleAwaitingContent } = previous;
  let base = previous.lineStart;
  let from = 0;
  if (previous.endsWithCr && appended.charCodeAt(0) === 10) {
    if (boundary === base) boundary++;
    base++;
    from = 1;
  }
  const appendedLf = appended.indexOf("\n", from);
  const appendedCr = appended.indexOf("\r", from);
  if (appendedLf === -1 && appendedCr === -1) {
    return {
      text: snapshot,
      lineStart: base,
      partial: previous.partial + (from === 0 ? appended : appended.slice(from)),
      partialLine: advancePartialLine(previous.partialLine, appended, from),
      endsWithCr: appended.length === 0 && previous.endsWithCr,
      openFence,
      boundary,
      titleAwaitingContent,
    };
  }
  // The unscanned text: the partial line and what was appended to it. `base` is where it starts
  // in the snapshot.
  const text = previous.partial + (from === 0 ? appended : appended.slice(from));
  const shift = previous.partial.length - from;
  let lineStart = 0;
  let nextLf = appendedLf === -1 ? -1 : appendedLf + shift;
  let nextCr = appendedCr === -1 ? -1 : appendedCr + shift;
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
    const firstLine = base + lineStart === 0;
    if (
      openFence === null &&
      !firstLine &&
      !titleAwaitingContent &&
      LIST_ITEM_START_PATTERN.test(line)
    ) {
      boundary = base + lineStart;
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
        boundary = base + newline + 1;
      }
    } else if (listFenceMatch) {
      openFence = {
        marker: listFenceMatch.marker,
        indent: listFenceMatch.indent,
        minIndent: listFenceMatch.indent,
      };
      titleAwaitingContent = false;
    } else if (openFence === null && BLANK_LINE_PATTERN.test(line) && !firstLine) {
      if (!titleAwaitingContent) {
        boundary = base + newline + 1;
      }
    } else if (openFence === null) {
      if (!firstLine && !titleAwaitingContent && TOP_LEVEL_HEADING_PATTERN.test(line)) {
        boundary = base + lineStart;
      }
      titleAwaitingContent = SECTION_TITLE_PATTERN.test(line);
    }
    lineStart = newline + 1;
    if (nextLf !== -1 && nextLf < lineStart) nextLf = text.indexOf("\n", lineStart);
    if (nextCr !== -1 && nextCr < lineStart) nextCr = text.indexOf("\r", lineStart);
  }
  const partial = text.slice(lineStart);
  return {
    text: snapshot,
    lineStart: base + lineStart,
    partial,
    partialLine: advancePartialLine(0, partial, 0),
    endsWithCr: text.charCodeAt(text.length - 1) === 13,
    openFence,
    boundary,
    titleAwaitingContent,
  };
}

// A partial line that starts a list item ends the text before it, though it may still grow.
function readyBoundary(scan: AssistantTextScan): number {
  return scan.openFence === null &&
    scan.lineStart > 0 &&
    !scan.titleAwaitingContent &&
    scan.partialLine === PARTIAL_LIST_ITEM
    ? scan.lineStart
    : scan.boundary;
}

/** Emit terminated lines only, except partial list-start lookahead for tight lists. Hold section titles until content follows. */
export function splitBufferedAssistantText(text: string): { ready: string; rest: string } {
  const boundary = readyBoundary(advanceScan(EMPTY_SCAN, text));
  if (boundary === -1) {
    return { ready: "", rest: text };
  }
  return { ready: text.slice(0, boundary), rest: text.slice(boundary) };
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
  readonly held: ProviderAdapter.ProviderAdapterV2Event | null;
  readonly dueAt: number;
  readonly scan: AssistantTextScan;
  // The latest snapshot's length while every snapshot since the first came with the text it
  // appended to the one before. `scan` then covers that snapshot, and the delivered `text` is a
  // prefix of it. Null once one came without.
  readonly appendOnlyLength: number | null;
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
 * held back that way is delivered whole once its message has been idle for `idleFlushMs`, so a
 * provider that pauses mid-turn still shows everything it wrote.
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
  return {
    filter(
      event: ProviderAdapter.ProviderAdapterV2Event,
      now: number,
    ): ProviderAdapter.ProviderAdapterV2Event | null {
      if (
        event.type === "node.updated" &&
        event.node.kind === "assistant_message" &&
        event.node.status === "running"
      )
        return null;
      const message = streamedMessage(event);
      if (!message) return event;
      const key = `${event.type}:${message.id}`;
      if (!message.streaming) {
        tracks.delete(key);
        return event;
      }
      if (mode === "turn") return null;
      const previous = tracks.get(key);
      const delivered = previous?.text ?? "";
      const appended =
        previous !== undefined &&
        previous.appendOnlyLength !== null &&
        (event.type === "message.updated" || event.type === "turn_item.updated") &&
        event.appendedText !== undefined &&
        message.text.length - event.appendedText.length === previous.appendOnlyLength
          ? appendToScan(previous.scan, message.text, event.appendedText)
          : undefined;
      const appendOnlyLength =
        previous === undefined || appended !== undefined ? message.text.length : null;
      const hold = (scan = appended ?? previous?.scan ?? EMPTY_SCAN) => {
        track(key, {
          text: delivered,
          at: previous?.at ?? Number.NEGATIVE_INFINITY,
          held: (
            appendOnlyLength === null
              ? message.text !== delivered
              : message.text.length !== delivered.length
          )
            ? event
            : null,
          dueAt: now + idleFlushMs,
          scan,
          appendOnlyLength,
        });
        return null;
      };
      if (previous && now - previous.at < 400) return hold();
      const scan = appended ?? advanceScan(previous?.scan ?? EMPTY_SCAN, message.text);
      const boundary = readyBoundary(scan);
      // An idle delivery may already show more than the next boundary; never shrink it. A
      // provider rewrite or truncation is not a prefix and replaces it. Append-only text has the
      // delivered text as a prefix, so lengths decide without comparing it again.
      if (
        appendOnlyLength === null
          ? delivered.startsWith(boundary === -1 ? "" : message.text.slice(0, boundary))
          : boundary <= delivered.length
      )
        return hold(scan);
      const ready = message.text.slice(0, boundary);
      track(key, {
        text: ready,
        at: now,
        held: ready.length !== message.text.length ? event : null,
        dueAt: now + idleFlushMs,
        scan,
        appendOnlyLength,
      });
      return withText(event, ready);
    },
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
          dueAt: now,
          scan: current.scan,
          appendOnlyLength: current.appendOnlyLength,
        });
      }
      return due;
    },
  };
}
