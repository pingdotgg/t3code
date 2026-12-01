import {
  retainTerminalSnapshotHistory,
  skipTerminalSnapshotContinuation,
  TERMINAL_SEQUENCE_GROUND,
  type TerminalSessionSnapshot,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
} from "@t3tools/contracts";

export interface TerminalOutputChunk {
  readonly startOffset: number;
  readonly data: string;
  readonly byteLength: number;
}

/** The PTY took this grid before the output at `offset` was written. */
export interface TerminalOutputResize {
  readonly offset: number;
  readonly cols: number;
  readonly rows: number;
}

export interface TerminalOutputState {
  readonly generation: number;
  readonly chunks: ReadonlyArray<TerminalOutputChunk>;
  // Output is only right at the grid it was written for: a shell redraws its prompt after a
  // resize with moves counted on the new grid. The first entry is the grid of the oldest
  // retained output.
  readonly resizes: ReadonlyArray<TerminalOutputResize>;
  readonly retainedBytes: number;
  readonly resetVersion: number;
  readonly nextOffset: number;
  // The terminal parser's state at the first retained code unit. Trimming can cut a control
  // sequence, and a replay has to skip the rest of it instead of printing it.
  readonly sequenceState: number;
  /** Parser state of a prefix omitted after the snapshot history. */
  readonly pendingSnapshotSequenceState?: number | undefined;
  /** Chunks before this offset are replayed to emulators but are no longer displayed text. */
  readonly textStartOffset: number;
}

export interface TerminalOutputCursor {
  readonly generation: number;
  readonly resetVersion: number;
  readonly offset: number;
  // The cut control sequence still open at `offset`, which the reader's terminal never entered.
  readonly sequenceState: number;
}

export const INITIAL_TERMINAL_OUTPUT_CURSOR = Object.freeze<TerminalOutputCursor>({
  generation: -1,
  resetVersion: -1,
  offset: 0,
  sequenceState: TERMINAL_SEQUENCE_GROUND,
});

export type TerminalOutputUpdate =
  | {
      readonly type: "none";
      readonly cursor: TerminalOutputCursor;
    }
  | {
      readonly type: "reset";
      readonly data: string;
      readonly resizes: ReadonlyArray<TerminalOutputUpdateResize>;
      readonly cursor: TerminalOutputCursor;
    }
  | {
      readonly type: "append";
      readonly cursor: TerminalOutputCursor;
      readonly data: string;
      readonly resizes: ReadonlyArray<TerminalOutputUpdateResize>;
    };

/** A resize to apply before writing `data` from index `at`. */
export interface TerminalOutputUpdateResize {
  readonly at: number;
  readonly cols: number;
  readonly rows: number;
}

const DEFAULT_TERMINAL_CHUNK_BYTES = 16 * 1024;
const MAX_TERMINAL_OUTPUT_CHUNKS = 1_024;
const MAX_TERMINAL_OUTPUT_RESIZES = 256;
const textEncoder = new TextEncoder();
// A BOM at a retained chunk boundary is terminal data, not an encoding marker.
const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

export const EMPTY_TERMINAL_OUTPUT_STATE = Object.freeze<TerminalOutputState>({
  generation: 0,
  chunks: Object.freeze([]),
  resizes: Object.freeze([]),
  retainedBytes: 0,
  resetVersion: 0,
  nextOffset: 0,
  sequenceState: TERMINAL_SEQUENCE_GROUND,
  textStartOffset: 0,
});

interface Utf8Chunk {
  readonly data: string;
  readonly byteLength: number;
}

function splitStringByUtf8Bytes(data: string, maxBytes: number): ReadonlyArray<Utf8Chunk> {
  if (data.length === 0) return [];

  const encoded = textEncoder.encode(data);
  if (encoded.byteLength <= maxBytes) {
    return [{ data, byteLength: encoded.byteLength }];
  }

  const chunks: Utf8Chunk[] = [];
  let offset = 0;
  while (offset < encoded.byteLength) {
    let end = Math.min(offset + maxBytes, encoded.byteLength);
    while (end < encoded.byteLength && ((encoded[end] ?? 0) & 0xc0) === 0x80) {
      end -= 1;
    }
    // A degenerate budget smaller than one code point still has to advance:
    // include the whole code point rather than looping forever.
    if (end === offset) {
      end = Math.min(offset + maxBytes, encoded.byteLength);
      while (end < encoded.byteLength && ((encoded[end] ?? 0) & 0xc0) === 0x80) {
        end += 1;
      }
    }
    const bytes = encoded.subarray(offset, end);
    chunks.push({ data: textDecoder.decode(bytes), byteLength: bytes.byteLength });
    offset = end;
  }

  return chunks;
}

function splitOutputChunks(
  data: string,
  firstOffset: number,
  maxChunkBytes = DEFAULT_TERMINAL_CHUNK_BYTES,
): {
  readonly chunks: ReadonlyArray<TerminalOutputChunk>;
  readonly nextOffset: number;
  readonly byteLength: number;
} {
  const split = splitStringByUtf8Bytes(data, maxChunkBytes);
  let byteLength = 0;
  let nextOffset = firstOffset;
  const chunks = split.map((chunk) => {
    byteLength += chunk.byteLength;
    const startOffset = nextOffset;
    nextOffset += chunk.data.length;
    return {
      startOffset,
      data: chunk.data,
      byteLength: chunk.byteLength,
    };
  });

  return {
    chunks,
    nextOffset,
    byteLength,
  };
}

function compactRetainedChunks(chunks: ReadonlyArray<TerminalOutputChunk>) {
  const compacted: TerminalOutputChunk[] = [];
  for (const chunk of chunks) {
    const previous = compacted.at(-1);
    if (
      previous !== undefined &&
      previous.startOffset + previous.data.length === chunk.startOffset &&
      previous.byteLength + chunk.byteLength <= DEFAULT_TERMINAL_CHUNK_BYTES
    ) {
      compacted[compacted.length - 1] = {
        startOffset: previous.startOffset,
        data: `${previous.data}${chunk.data}`,
        byteLength: previous.byteLength + chunk.byteLength,
      };
    } else {
      compacted.push(chunk);
    }
  }
  return compacted;
}

function trimOutputChunkStart(
  chunk: TerminalOutputChunk,
  bytesToDrop: number,
): TerminalOutputChunk {
  let offset = 0;
  let droppedBytes = 0;
  while (droppedBytes < bytesToDrop && offset < chunk.data.length) {
    const codepoint = chunk.data.codePointAt(offset)!;
    droppedBytes += codepoint <= 0x7f ? 1 : codepoint <= 0x7ff ? 2 : codepoint <= 0xffff ? 3 : 4;
    offset += codepoint <= 0xffff ? 1 : 2;
  }
  return {
    ...chunk,
    startOffset: chunk.startOffset + offset,
    data: chunk.data.slice(offset),
    byteLength: chunk.byteLength - droppedBytes,
  };
}

function appendOutput(
  current: TerminalOutputState,
  data: string,
  maxBufferBytes: number,
): TerminalOutputState {
  const pending = current.pendingSnapshotSequenceState;
  if (pending === undefined || data.length === 0) {
    return appendRetainedOutput(current, data, maxBufferBytes);
  }
  const continuation = skipTerminalSnapshotContinuation(pending, data);
  return appendRetainedOutput(
    {
      ...current,
      pendingSnapshotSequenceState:
        continuation.state === TERMINAL_SEQUENCE_GROUND ? undefined : continuation.state,
    },
    continuation.data,
    maxBufferBytes,
  );
}

function appendRetainedOutput(
  current: TerminalOutputState,
  data: string,
  maxBufferBytes: number,
): TerminalOutputState {
  if (data.length === 0) return current;
  if (maxBufferBytes <= 0) {
    return {
      generation: current.generation,
      chunks: [],
      resizes: current.resizes.slice(-1),
      retainedBytes: 0,
      resetVersion: current.resetVersion + 1,
      nextOffset: current.nextOffset + data.length,
      sequenceState: TERMINAL_SEQUENCE_GROUND,
      textStartOffset: current.textStartOffset,
    };
  }
  const appended = splitOutputChunks(
    data,
    current.nextOffset,
    Math.min(DEFAULT_TERMINAL_CHUNK_BYTES, Math.max(1, maxBufferBytes)),
  );

  const chunks = [...current.chunks, ...appended.chunks];
  let retainedBytes = current.retainedBytes + appended.byteLength;
  let sequenceState = current.sequenceState;
  let firstRetainedIndex = 0;
  while (retainedBytes > maxBufferBytes && firstRetainedIndex < chunks.length) {
    const first = chunks[firstRetainedIndex]!;
    const bytesToDrop = retainedBytes - maxBufferBytes;
    if (bytesToDrop < first.byteLength) {
      const trimmed = trimOutputChunkStart(first, bytesToDrop);
      sequenceState = terminalSequenceStateAfter(
        sequenceState,
        first.data,
        0,
        first.data.length - trimmed.data.length,
      );
      retainedBytes -= first.byteLength - trimmed.byteLength;
      if (trimmed.byteLength > 0) {
        chunks[firstRetainedIndex] = trimmed;
      } else {
        firstRetainedIndex += 1;
      }
      break;
    }
    sequenceState = terminalSequenceStateAfter(sequenceState, first.data);
    retainedBytes -= first.byteLength;
    firstRetainedIndex += 1;
  }

  let retainedChunks = firstRetainedIndex === 0 ? chunks : chunks.slice(firstRetainedIndex);
  if (retainedChunks.length > MAX_TERMINAL_OUTPUT_CHUNKS) {
    retainedChunks = compactRetainedChunks(retainedChunks);
    const excessChunks = retainedChunks.length - MAX_TERMINAL_OUTPUT_CHUNKS;
    if (excessChunks > 0) {
      for (const chunk of retainedChunks.slice(0, excessChunks)) {
        sequenceState = terminalSequenceStateAfter(sequenceState, chunk.data);
        retainedBytes -= chunk.byteLength;
      }
      retainedChunks = retainedChunks.slice(excessChunks);
    }
  }

  return {
    generation: current.generation,
    chunks: retainedChunks,
    resizes: retainedResizes(current.resizes, retainedChunks[0]?.startOffset),
    retainedBytes,
    resetVersion: current.resetVersion,
    nextOffset: appended.nextOffset,
    sequenceState,
    pendingSnapshotSequenceState: current.pendingSnapshotSequenceState,
    textStartOffset: current.textStartOffset,
  };
}

/** Drops the resizes that only trimmed output was written under, keeping the grid it ended at. */
function retainedResizes(
  resizes: ReadonlyArray<TerminalOutputResize>,
  firstRetainedOffset: number | undefined,
): ReadonlyArray<TerminalOutputResize> {
  if (firstRetainedOffset === undefined) return resizes.slice(-1);
  let first = 0;
  while (first + 1 < resizes.length && resizes[first + 1]!.offset <= firstRetainedOffset) {
    first += 1;
  }
  return first === 0 ? resizes : resizes.slice(first);
}

function resizeOutput(
  current: TerminalOutputState,
  grid: { readonly cols: number; readonly rows: number },
): TerminalOutputState {
  const last = current.resizes.at(-1);
  if (last?.cols === grid.cols && last.rows === grid.rows) return current;
  // Only the last of several resizes with no output between them shaped what follows.
  const earlier =
    last?.offset === current.nextOffset ? current.resizes.slice(0, -1) : current.resizes;
  return {
    ...current,
    resizes: [...earlier, { offset: current.nextOffset, ...grid }].slice(
      -MAX_TERMINAL_OUTPUT_RESIZES,
    ),
  };
}

/** The grid the text beginning at `start` was written for, then each resize placed in it. */
function updateResizes(
  resizes: ReadonlyArray<TerminalOutputResize>,
  start: number,
): ReadonlyArray<TerminalOutputUpdateResize> {
  const placed: TerminalOutputUpdateResize[] = [];
  for (const resize of resizes) {
    const at = Math.max(0, resize.offset - start);
    if (placed.at(-1)?.at === at) placed.pop();
    placed.push({ at, cols: resize.cols, rows: resize.rows });
  }
  return placed;
}

function resetOutput(
  current: TerminalOutputState,
  snapshot: Pick<TerminalSessionSnapshot, "history" | "historySequenceState" | "cols" | "rows">,
  maxBufferBytes: number,
): TerminalOutputState {
  const retained = retainTerminalSnapshotHistory(snapshot.history, maxBufferBytes);
  const reset = splitOutputChunks(
    retained.history,
    0,
    Math.min(DEFAULT_TERMINAL_CHUNK_BYTES, Math.max(1, maxBufferBytes)),
  );
  return {
    generation: current.generation,
    chunks: reset.chunks,
    resizes:
      snapshot.cols === undefined || snapshot.rows === undefined
        ? []
        : [{ offset: 0, cols: snapshot.cols, rows: snapshot.rows }],
    retainedBytes: reset.byteLength,
    resetVersion: current.resetVersion + 1,
    nextOffset: reset.nextOffset,
    sequenceState: TERMINAL_SEQUENCE_GROUND,
    pendingSnapshotSequenceState: snapshot.historySequenceState ?? retained.historySequenceState,
    textStartOffset: 0,
  };
}

// Erases the screen and scrollback only. A full emulator reset would drop the
// screen and input modes the still-running program negotiated.
const CLEAR_TERMINAL_TEXT = "\u001b[H\u001b[2J\u001b[3J";

/** Earlier output stays retained so a replay from the start restores those modes. */
function clearOutput(
  current: TerminalOutputState,
  maxBufferBytes: number,
  pendingControlSequence = "",
): TerminalOutputState {
  const data = CLEAR_TERMINAL_TEXT + pendingControlSequence;
  // The erase rides over the budget: trimming here would evict the output that set those modes.
  const cleared = appendOutput(
    { ...current, pendingSnapshotSequenceState: undefined },
    data,
    maxBufferBytes <= 0
      ? maxBufferBytes
      : Math.max(maxBufferBytes, current.retainedBytes + textEncoder.encode(data).byteLength),
  );
  return { ...cleared, textStartOffset: cleared.nextOffset };
}

/** Everything a fresh emulator replays: retained output from outside any control sequence. */
export function terminalOutputReplay(output: TerminalOutputState): string {
  const text = output.chunks.map((chunk) => chunk.data).join("");
  return text.slice(terminalSequenceEnd(output.sequenceState, text));
}

/** The output as plain text, for surfaces that do not interpret escape sequences. */
export function terminalOutputText(output: TerminalOutputState): string {
  const text = output.chunks.map((chunk) => chunk.data).join("");
  const firstOffset = output.chunks[0]?.startOffset ?? output.nextOffset;
  const start = Math.max(0, output.textStartOffset - firstOffset);
  const sequenceState = terminalSequenceStateAfter(output.sequenceState, text, 0, start);
  const visible = text.slice(start);
  return visible.slice(terminalSequenceEnd(sequenceState, visible));
}

export function readTerminalOutputUpdate(
  output: TerminalOutputState,
  cursor: TerminalOutputCursor,
): TerminalOutputUpdate {
  const position = {
    generation: output.generation,
    resetVersion: output.resetVersion,
    offset: output.nextOffset,
  };
  const firstChunk = output.chunks[0];
  if (
    cursor.generation !== output.generation ||
    cursor.resetVersion !== output.resetVersion ||
    cursor.offset < (firstChunk?.startOffset ?? output.nextOffset)
  ) {
    const text = output.chunks.map((chunk) => chunk.data).join("");
    const start = terminalSequenceEnd(output.sequenceState, text);
    return {
      type: "reset",
      data: text.slice(start),
      resizes: updateResizes(
        output.resizes,
        (firstChunk?.startOffset ?? output.nextOffset) + start,
      ),
      cursor: {
        ...position,
        sequenceState: terminalSequenceStateAfter(output.sequenceState, text, 0, start),
      },
    };
  }

  // Appends and compaction preserve offset order, so unread chunks form a suffix.
  let firstUnread = output.chunks.length;
  while (firstUnread > 0) {
    const chunk = output.chunks[firstUnread - 1]!;
    if (!(chunk.startOffset + chunk.data.length > cursor.offset)) break;
    firstUnread -= 1;
  }
  const text = output.chunks
    .slice(firstUnread)
    .map((chunk) => chunk.data.slice(Math.max(0, cursor.offset - chunk.startOffset)))
    .join("");
  const start = terminalSequenceEnd(cursor.sequenceState, text);
  const nextCursor = {
    ...position,
    sequenceState: terminalSequenceStateAfter(cursor.sequenceState, text, 0, start),
  };
  if (start === text.length) {
    return { type: "none", cursor: nextCursor };
  }
  return {
    type: "append",
    data: text.slice(start),
    resizes: updateResizes(output.resizes, cursor.offset + start),
    cursor: nextCursor,
  };
}

/** One write to a terminal that takes its PTY grid with each write. */
export interface TerminalOutputWrite {
  readonly data: string;
  readonly reset: boolean;
  readonly grid: { readonly cols: number; readonly rows: number } | null;
  /** Output from before a later resize: draw it on exactly this grid, then take the next. */
  readonly history: boolean;
}

/** An update as writes in order, split where the PTY changed size. */
export function terminalOutputWrites(
  update: TerminalOutputUpdate,
): ReadonlyArray<TerminalOutputWrite> {
  if (update.type === "none") return [];
  const writes: TerminalOutputWrite[] = [];
  const bounds = [...update.resizes, { at: update.data.length, cols: 0, rows: 0 }];
  let start = 0;
  let grid: TerminalOutputWrite["grid"] = null;
  for (const bound of bounds) {
    const data = update.data.slice(start, bound.at);
    const last = bound === bounds.at(-1);
    const reset = update.type === "reset" && writes.length === 0;
    if (data.length > 0 || (last && reset)) writes.push({ data, reset, grid, history: !last });
    start = bound.at;
    grid = { cols: bound.cols, rows: bound.rows };
  }
  return writes;
}

// OSC 133;A;redraw=1 asks a renderer to clear the prompt when it resizes, because the shell
// redraws it; redraw=last asks that for its last line. The shell only redraws when the PTY
// changes size, so a renderer that resizes without resizing the PTY turns the request off.
const PROMPT_REDRAW_MARK = /\u001b\]133;A;redraw=(?:1|last)/gu;
const PROMPT_REDRAW_MARKS = ["\u001b]133;A;redraw=1", "\u001b]133;A;redraw=last"];
const PROMPT_KEPT_MARK = "\u001b]133;A;redraw=0";

/** One per renderer: a mark can arrive split across two writes. */
export function createPromptRedrawFilter() {
  let held = "";
  return {
    filter(data: string): string {
      const text = held + data;
      let keep = Math.min(text.length, PROMPT_REDRAW_MARKS[1]!.length - 1);
      while (
        keep > 0 &&
        !PROMPT_REDRAW_MARKS.some(
          (mark) => mark.length > keep && mark.startsWith(text.slice(-keep)),
        )
      ) {
        keep -= 1;
      }
      held = text.slice(text.length - keep);
      return text.slice(0, text.length - keep).replace(PROMPT_REDRAW_MARK, PROMPT_KEPT_MARK);
    },
    /** Returns what was held back, for a renderer that stops filtering. */
    reset(): string {
      const pending = held;
      held = "";
      return pending;
    },
  };
}

export { appendOutput, clearOutput, resetOutput, resizeOutput };
