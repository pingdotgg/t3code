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

// Matches LIST_ITEM_START_PATTERN on the trimmed partial line.
const PARTIAL_LIST_ITEM_START_PATTERN = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t][ \t\r]*[^ \t\r]/;
// Every prefix of a PARTIAL_LIST_ITEM_START_PATTERN match; a partial line outside it never matches.
const PARTIAL_LIST_ITEM_PREFIX_PATTERN =
  /^[ \t]*(?:\d{1,9}|(?:[-*+]|\d{1,9}[.)])(?:[ \t][ \t\r]*)?)?$/;

interface AssistantTextScan {
  // The scanned text, kept to check that the next snapshot extends it; scanning never reads it.
  readonly text: string;
  // Start of the partial line; every line before it has been scanned.
  readonly lineStart: number;
  // The partial line, so appends read only the new text and the line they end.
  readonly partial: string;
  // Whether the partial line starts a list item; null while more text could still decide it.
  readonly partialListStart: boolean | null;
  // The scanned text ends with a CR whose LF may arrive in the next append.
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
  partialListStart: null,
  endsWithCr: false,
  openFence: null,
  boundary: -1,
  titleAwaitingContent: false,
};

function trimLineEnd(line: string): string {
  let end = line.length;
  while (end > 0) {
    const char = line.charCodeAt(end - 1);
    if (char !== 32 && char !== 9 && char !== 13) break;
    end--;
  }
  return line.slice(0, end);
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

/** Scans the lines `chunk` terminates, where `text` is `previous.text` followed by `chunk`. */
function appendScan(previous: AssistantTextScan, chunk: string, text: string): AssistantTextScan {
  let { openFence, boundary, lineStart, titleAwaitingContent, partial } = previous;
  const offset = previous.text.length;
  let partStart = 0;
  if (previous.endsWithCr && chunk.charCodeAt(0) === 10) {
    if (boundary === lineStart) boundary++;
    lineStart++;
    partStart = 1;
  }
  let lineEnded = partStart > 0;
  let nextLf = chunk.indexOf("\n", partStart);
  let nextCr = chunk.indexOf("\r", partStart);
  for (;;) {
    const lineEnd = nextLf === -1 ? nextCr : nextCr === -1 || nextLf < nextCr ? nextLf : nextCr;
    if (lineEnd === -1) break;
    const line = trimLineEnd(`${partial}${chunk.slice(partStart, lineEnd)}`);
    let newline = offset + lineEnd;
    if (chunk.charCodeAt(lineEnd) === 13 && chunk.charCodeAt(lineEnd + 1) === 10) newline++;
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
    partStart = lineStart - offset;
    partial = "";
    lineEnded = true;
    if (nextLf !== -1 && nextLf < partStart) nextLf = chunk.indexOf("\n", partStart);
    if (nextCr !== -1 && nextCr < partStart) nextCr = chunk.indexOf("\r", partStart);
  }
  partial = `${partial}${chunk.slice(partStart)}`;
  // A match only grows, and a line outside every match's prefixes never matches, so only an
  // undecided partial line is tested again.
  let partialListStart = lineEnded ? null : previous.partialListStart;
  if (partialListStart === null) {
    partialListStart = PARTIAL_LIST_ITEM_START_PATTERN.test(partial)
      ? true
      : PARTIAL_LIST_ITEM_PREFIX_PATTERN.test(partial)
        ? null
        : false;
  }
  return {
    text,
    lineStart,
    partial,
    partialListStart,
    endsWithCr:
      chunk.length === 0 ? previous.endsWithCr : chunk.charCodeAt(chunk.length - 1) === 13,
    openFence,
    boundary,
    titleAwaitingContent,
  };
}

/** Scans `text`, resuming after `previous` when `text` extends it. */
function advanceScan(previous: AssistantTextScan, text: string): AssistantTextScan {
  return text.startsWith(previous.text)
    ? appendScan(previous, text.slice(previous.text.length), text)
    : appendScan(EMPTY_SCAN, text, text);
}

function readyBoundary(scan: AssistantTextScan): number {
  if (
    scan.openFence === null &&
    scan.lineStart > 0 &&
    !scan.titleAwaitingContent &&
    scan.partialListStart === true
  )
    return scan.lineStart;
  return scan.boundary;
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
  // `text` is a prefix of `scan.text`, so comparing boundary offsets compares the texts.
  readonly extendsDelivered: boolean;
  // `scan.text` is the latest snapshot, so an append to it continues the scan.
  readonly scanIsLatest: boolean;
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
  if (event.type === "message.updated") {
    const { textAppend: _, ...rest } = event;
    return { ...rest, message: { ...event.message, text } };
  }
  if (
    event.type === "turn_item.updated" &&
    (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
  ) {
    const { textAppend: _, ...rest } = event;
    return { ...rest, turnItem: { ...event.turnItem, text } };
  }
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
      const base = previous?.scan ?? EMPTY_SCAN;
      const hold = (
        scan = base,
        extendsDelivered = previous?.extendsDelivered ?? true,
        scanIsLatest = true,
      ) => {
        track(key, {
          text: delivered,
          at: previous?.at ?? Number.NEGATIVE_INFINITY,
          held: message.text !== delivered ? event : null,
          dueAt: now + idleFlushMs,
          scan,
          extendsDelivered,
          scanIsLatest,
        });
        return null;
      };
      // Reading a growing snapshot copies its whole text, so an append to the scanned snapshot is
      // scanned on its own and the text is read only to deliver it.
      const append =
        event.type === "message.updated" || event.type === "turn_item.updated"
          ? event.textAppend
          : undefined;
      const appended =
        append !== undefined &&
        (previous?.scanIsLatest ?? true) &&
        append.offset === base.text.length &&
        append.offset + append.text.length === message.text.length;
      if (previous && now - previous.at < 400)
        return appended
          ? hold(appendScan(base, append.text, message.text))
          : hold(base, previous.extendsDelivered, false);
      const scan = appended
        ? appendScan(base, append.text, message.text)
        : advanceScan(base, message.text);
      const boundary = readyBoundary(scan);
      const extendsDelivered = appended && (previous?.extendsDelivered ?? true);
      if (extendsDelivered && boundary <= delivered.length) return hold(scan, true);
      const ready = boundary === -1 ? "" : message.text.slice(0, boundary);
      // An idle delivery may already show more than the next boundary; never shrink it. A
      // provider rewrite or truncation is not a prefix and replaces it.
      if (!extendsDelivered && delivered.startsWith(ready))
        return hold(scan, delivered.length <= ready.length);
      track(key, {
        text: ready,
        at: now,
        held: ready !== message.text ? event : null,
        dueAt: now + idleFlushMs,
        scan,
        extendsDelivered: true,
        scanIsLatest: true,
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
        const text = streamedMessage(event)?.text ?? current.text;
        tracks.set(key, {
          text,
          at: now,
          held: null,
          dueAt: now,
          scan: current.scan,
          extendsDelivered: current.scan.text === text,
          scanIsLatest: current.scanIsLatest,
        });
      }
      return due;
    },
  };
}
