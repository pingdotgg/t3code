import {
  retainTerminalSnapshotHistory,
  skipTerminalSnapshotContinuation,
  TERMINAL_SEQUENCE_GROUND,
  terminalModesAfter,
  terminalModesReplay,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
  type TerminalSessionSnapshot,
} from "@t3tools/contracts/terminal";

export interface TerminalOutputChunk {
  readonly startOffset: number;
  readonly data: string;
  readonly byteLength: number;
}

export interface TerminalOutputState {
  readonly generation: number;
  readonly chunks: ReadonlyArray<TerminalOutputChunk>;
  readonly retainedBytes: number;
  readonly resetVersion: number;
  readonly nextOffset: number;
  // The terminal parser's state at the first retained code unit. Trimming can cut a control
  // sequence, and a replay has to skip the rest of it instead of printing it.
  readonly sequenceState: number;
  /** Output that restores the modes the trimmed chunks set, for a replay to start with. */
  readonly modes: string;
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
      readonly cursor: TerminalOutputCursor;
    }
  | {
      readonly type: "append";
      readonly cursor: TerminalOutputCursor;
      readonly data: string;
    };

const DEFAULT_TERMINAL_CHUNK_BYTES = 16 * 1024;
const MAX_TERMINAL_OUTPUT_CHUNKS = 1_024;
// Joining a larger write costs more in string copies than the chunk it saves.
const MAX_COALESCED_WRITE_BYTES = 1_024;
const textEncoder = new TextEncoder();
// A BOM at a retained chunk boundary is terminal data, not an encoding marker.
const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

export const EMPTY_TERMINAL_OUTPUT_STATE = Object.freeze<TerminalOutputState>({
  generation: 0,
  chunks: Object.freeze([]),
  retainedBytes: 0,
  resetVersion: 0,
  nextOffset: 0,
  sequenceState: TERMINAL_SEQUENCE_GROUND,
  modes: "",
  textStartOffset: 0,
});

interface Utf8Chunk {
  readonly data: string;
  readonly byteLength: number;
}

function utf8ByteLengthFast(data: string): number {
  const len = data.length;
  let bytes = len;
  for (let i = 0; i < len; i += 1) {
    const code = data.charCodeAt(i);
    if (code < 0x80) continue;
    if (code < 0x800) {
      bytes += 1;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = data.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 2;
        i += 1;
      } else {
        bytes += 2;
      }
    } else {
      bytes += 2;
    }
  }
  return bytes;
}

function splitStringByUtf8Bytes(data: string, maxBytes: number): ReadonlyArray<Utf8Chunk> {
  if (data.length === 0) return [];
  if (data.length * 3 <= maxBytes) {
    return [{ data, byteLength: utf8ByteLengthFast(data) }];
  }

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
  if (data.length === 0) {
    return { chunks: [], nextOffset: firstOffset, byteLength: 0 };
  }
  if (data.length * 3 <= maxChunkBytes) {
    const byteLength = utf8ByteLengthFast(data);
    return {
      chunks: [{ startOffset: firstOffset, data, byteLength }],
      nextOffset: firstOffset + data.length,
      byteLength,
    };
  }
  const split = splitStringByUtf8Bytes(data, maxChunkBytes);
  let byteLength = 0;
  let nextOffset = firstOffset;
  const chunks = new Array<TerminalOutputChunk>(split.length);
  for (let i = 0; i < split.length; i += 1) {
    const chunk = split[i]!;
    byteLength += chunk.byteLength;
    const startOffset = nextOffset;
    nextOffset += chunk.data.length;
    chunks[i] = {
      startOffset,
      data: chunk.data,
      byteLength: chunk.byteLength,
    };
  }

  return {
    chunks,
    nextOffset,
    byteLength,
  };
}

function joinOutputChunks(
  previous: TerminalOutputChunk,
  next: TerminalOutputChunk,
  maxChunkBytes: number,
): TerminalOutputChunk | undefined {
  if (
    previous.startOffset + previous.data.length !== next.startOffset ||
    previous.byteLength + next.byteLength > maxChunkBytes
  ) {
    return undefined;
  }
  // A split surrogate pair is 3 + 3 bytes apart but 4 joined, so its halves stay in separate chunks.
  // Reading the end of `previous` flattens a string built by appends, so check `next` first.
  if (
    (next.data.charCodeAt(0) & 0xfc00) === 0xdc00 &&
    (previous.data.charCodeAt(previous.data.length - 1) & 0xfc00) === 0xd800
  ) {
    return undefined;
  }
  return {
    startOffset: previous.startOffset,
    data: `${previous.data}${next.data}`,
    byteLength: previous.byteLength + next.byteLength,
  };
}

function compactRetainedChunks(chunks: ReadonlyArray<TerminalOutputChunk>) {
  const compacted: TerminalOutputChunk[] = [];
  for (const chunk of chunks) {
    const previous = compacted.at(-1);
    const joined = previous && joinOutputChunks(previous, chunk, DEFAULT_TERMINAL_CHUNK_BYTES);
    if (joined !== undefined) {
      compacted[compacted.length - 1] = joined;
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
  // Every non-ASCII UTF-16 code unit encodes to >=2 UTF-8 bytes (surrogate pairs: 2 units -> 4 bytes),
  // so equal lengths guarantee pure ASCII and an O(1) slice offset.
  if (chunk.byteLength === chunk.data.length) {
    const offset = Math.min(bytesToDrop, chunk.data.length);
    return {
      startOffset: chunk.startOffset + offset,
      data: chunk.data.slice(offset),
      byteLength: chunk.byteLength - offset,
    };
  }
  let offset = 0;
  let droppedBytes = 0;
  const data = chunk.data;
  const len = data.length;
  while (droppedBytes < bytesToDrop && offset < len) {
    const code = data.charCodeAt(offset);
    if (code < 0x80) {
      droppedBytes += 1;
      offset += 1;
    } else if (code < 0x800) {
      droppedBytes += 2;
      offset += 1;
    } else if (code >= 0xd800 && code <= 0xdbff && offset + 1 < len) {
      const next = data.charCodeAt(offset + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        droppedBytes += 4;
        offset += 2;
      } else {
        droppedBytes += 3;
        offset += 1;
      }
    } else {
      droppedBytes += 3;
      offset += 1;
    }
  }
  return {
    startOffset: chunk.startOffset + offset,
    data: data.slice(offset),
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
      retainedBytes: 0,
      resetVersion: current.resetVersion + 1,
      nextOffset: current.nextOffset + data.length,
      sequenceState: TERMINAL_SEQUENCE_GROUND,
      modes: current.modes,
      textStartOffset: current.textStartOffset,
    };
  }
  const maxChunkBytes = Math.min(DEFAULT_TERMINAL_CHUNK_BYTES, Math.max(1, maxBufferBytes));
  const appended = splitOutputChunks(data, current.nextOffset, maxChunkBytes);

  const currentLen = current.chunks.length;
  const appendedLen = appended.chunks.length;
  const totalLen = currentLen + appendedLen;
  let retainedBytes = current.retainedBytes + appended.byteLength;
  let sequenceState = current.sequenceState;
  let modes = current.modes;
  let firstRetainedIndex = 0;
  let replacedFirst: TerminalOutputChunk | undefined;
  // Native views cap what they replay at the same budget, so the modes have to fit in it too.
  while (retainedBytes + modes.length > maxBufferBytes && firstRetainedIndex < totalLen) {
    const first =
      replacedFirst ??
      (firstRetainedIndex < currentLen
        ? current.chunks[firstRetainedIndex]!
        : appended.chunks[firstRetainedIndex - currentLen]!);
    const bytesToDrop = retainedBytes + modes.length - maxBufferBytes;
    if (bytesToDrop < first.byteLength) {
      const trimmed = trimOutputChunkStart(first, bytesToDrop);
      sequenceState = terminalSequenceStateAfter(
        sequenceState,
        first.data,
        0,
        first.data.length - trimmed.data.length,
      );
      modes = terminalModesAfter(
        modes,
        first.data.slice(0, first.data.length - trimmed.data.length),
      );
      retainedBytes -= first.byteLength - trimmed.byteLength;
      replacedFirst = trimmed.byteLength > 0 ? trimmed : undefined;
      if (replacedFirst === undefined) firstRetainedIndex += 1;
      continue;
    }
    sequenceState = terminalSequenceStateAfter(sequenceState, first.data);
    modes = terminalModesAfter(modes, first.data);
    retainedBytes -= first.byteLength;
    replacedFirst = undefined;
    firstRetainedIndex += 1;
  }

  let retainedChunks: TerminalOutputChunk[];
  if (firstRetainedIndex >= totalLen) {
    retainedChunks = [];
  } else if (firstRetainedIndex >= currentLen) {
    retainedChunks = appended.chunks.slice(firstRetainedIndex - currentLen);
    if (replacedFirst !== undefined) retainedChunks[0] = replacedFirst;
  } else {
    const fromCurrent = currentLen - firstRetainedIndex;
    retainedChunks = new Array<TerminalOutputChunk>(fromCurrent);
    for (let i = 0; i < fromCurrent; i += 1) {
      retainedChunks[i] = current.chunks[firstRetainedIndex + i]!;
    }
    if (replacedFirst !== undefined) retainedChunks[0] = replacedFirst;
    // The newest write stays its own chunk: clients read after every write, and slicing it out of a
    // joined string would copy that whole string each time.
    const last = retainedChunks[fromCurrent - 1]!;
    if (fromCurrent > 1 && last.byteLength <= MAX_COALESCED_WRITE_BYTES) {
      const previous = retainedChunks[fromCurrent - 2]!;
      const joined = joinOutputChunks(previous, last, maxChunkBytes);
      if (joined !== undefined) {
        retainedChunks.pop();
        retainedChunks[fromCurrent - 2] = joined;
      } else {
        // `previous` is full. A regex makes V8 flatten it, which frees the string node kept for every
        // joined write; an unused charCodeAt would be optimized away.
        /^/.test(previous.data);
      }
    }
    for (const chunk of appended.chunks) retainedChunks.push(chunk);
  }
  if (retainedChunks.length > MAX_TERMINAL_OUTPUT_CHUNKS) {
    retainedChunks = compactRetainedChunks(retainedChunks);
    const excessChunks = retainedChunks.length - MAX_TERMINAL_OUTPUT_CHUNKS;
    if (excessChunks > 0) {
      for (let i = 0; i < excessChunks; i += 1) {
        const chunk = retainedChunks[i]!;
        sequenceState = terminalSequenceStateAfter(sequenceState, chunk.data);
        modes = terminalModesAfter(modes, chunk.data);
        retainedBytes -= chunk.byteLength;
      }
      retainedChunks = retainedChunks.slice(excessChunks);
    }
  }

  return {
    generation: current.generation,
    chunks: retainedChunks,
    retainedBytes,
    resetVersion: current.resetVersion,
    nextOffset: appended.nextOffset,
    sequenceState,
    modes,
    pendingSnapshotSequenceState: current.pendingSnapshotSequenceState,
    textStartOffset: current.textStartOffset,
  };
}

function resetOutput(
  current: TerminalOutputState,
  snapshot: Pick<TerminalSessionSnapshot, "history" | "historySequenceState">,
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
    retainedBytes: reset.byteLength,
    resetVersion: current.resetVersion + 1,
    nextOffset: reset.nextOffset,
    sequenceState: TERMINAL_SEQUENCE_GROUND,
    modes: "",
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
  // The erase rides over the budget, so a view fed the whole replay can append it. Once a replay
  // starts with `modes` it has to fit: native views would cut an oversized one inside them.
  const cleared = appendOutput(
    { ...current, pendingSnapshotSequenceState: undefined },
    data,
    maxBufferBytes <= 0 || current.modes !== ""
      ? maxBufferBytes
      : Math.max(maxBufferBytes, current.retainedBytes + textEncoder.encode(data).byteLength),
  );
  return { ...cleared, textStartOffset: cleared.nextOffset };
}

// Status, attribute, mode, version, keyboard, size and colour queries, which an emulator answers
// into the PTY. The server strips them from the history it sends; live output still has them.
const TERMINAL_QUERIES =
  /\x1b(?:\[(?:\??[\d;]*n|[>=?]?[\d;]*c|\??[\d;]*\$p|>[\d;]*q|\?u|(?:1[468]|21)t)|\](?:1[0-2](?:;\?){1,3}|4(?:;\d+;\?){1,256})(?:\x07|\x1b\\)|P[$+]q[\x20-\x7e]*\x1b\\)/g;

/**
 * Blanks queries that were already answered live, so a new view does not answer them again.
 * CAN draws nothing and keeps every offset, so a view that is still behind resumes where it was.
 */
export function withoutTerminalQueries(output: TerminalOutputState): TerminalOutputState {
  const text = output.chunks.map((chunk) => chunk.data).join("");
  const blanked = text.replace(TERMINAL_QUERIES, (query) => "\x18".repeat(query.length));
  if (blanked === text) return output;
  let offset = 0;
  const chunks = output.chunks.map((chunk) => ({
    ...chunk,
    data: blanked.slice(offset, (offset += chunk.data.length)),
  }));
  return { ...output, chunks };
}

function replayFromStart(output: TerminalOutputState) {
  const text = output.chunks.map((chunk) => chunk.data).join("");
  const start = terminalSequenceEnd(output.sequenceState, text);
  const skipped = text.slice(0, start);
  return {
    data: terminalModesReplay(terminalModesAfter(output.modes, skipped)) + text.slice(start),
    sequenceState: terminalSequenceStateAfter(output.sequenceState, skipped),
  };
}

/** Everything a fresh emulator replays: retained output from outside any control sequence. */
export function terminalOutputReplay(output: TerminalOutputState): string {
  return replayFromStart(output).data;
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
    const { data, sequenceState } = replayFromStart(output);
    return { type: "reset", data, cursor: { ...position, sequenceState } };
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
  return { type: "append", data: text.slice(start), cursor: nextCursor };
}

export { appendOutput, clearOutput, resetOutput };
