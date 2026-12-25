import {
  retainTerminalSnapshotHistory,
  skipTerminalSnapshotContinuation,
  TERMINAL_SEQUENCE_GROUND,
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
  let firstRetainedIndex = 0;
  let replacedFirst: TerminalOutputChunk | undefined;
  while (retainedBytes > maxBufferBytes && firstRetainedIndex < totalLen) {
    const first =
      firstRetainedIndex < currentLen
        ? current.chunks[firstRetainedIndex]!
        : appended.chunks[firstRetainedIndex - currentLen]!;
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
        replacedFirst = trimmed;
      } else {
        firstRetainedIndex += 1;
      }
      break;
    }
    sequenceState = terminalSequenceStateAfter(sequenceState, first.data);
    retainedBytes -= first.byteLength;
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
    const lastCurrent =
      fromCurrent === 1 && replacedFirst !== undefined
        ? replacedFirst
        : current.chunks[currentLen - 1]!;
    const firstAppended = appendedLen > 0 ? appended.chunks[0] : undefined;
    // Avoid joining a split UTF-16 surrogate pair whose combined UTF-8 length would be 4 bytes instead of 3 + 3.
    const lastTailChar = lastCurrent.data.charCodeAt(lastCurrent.data.length - 1);
    const firstNextChar = firstAppended !== undefined ? firstAppended.data.charCodeAt(0) : 0;
    const joinsSplitSurrogatePair =
      lastTailChar >= 0xd800 &&
      lastTailChar <= 0xdbff &&
      firstNextChar >= 0xdc00 &&
      firstNextChar <= 0xdfff;
    const canCoalesceTail =
      firstAppended !== undefined &&
      !joinsSplitSurrogatePair &&
      lastCurrent.startOffset + lastCurrent.data.length === firstAppended.startOffset &&
      lastCurrent.byteLength + firstAppended.byteLength <= maxChunkBytes;
    if (canCoalesceTail) {
      retainedChunks = new Array<TerminalOutputChunk>(fromCurrent + appendedLen - 1);
      for (let i = 0; i < fromCurrent - 1; i += 1) {
        retainedChunks[i] = current.chunks[firstRetainedIndex + i]!;
      }
      if (replacedFirst !== undefined && fromCurrent > 1) retainedChunks[0] = replacedFirst;
      retainedChunks[fromCurrent - 1] = {
        startOffset: lastCurrent.startOffset,
        data: `${lastCurrent.data}${firstAppended.data}`,
        byteLength: lastCurrent.byteLength + firstAppended.byteLength,
      };
      for (let i = 1; i < appendedLen; i += 1) {
        retainedChunks[fromCurrent - 1 + i] = appended.chunks[i]!;
      }
    } else {
      retainedChunks = new Array<TerminalOutputChunk>(fromCurrent + appendedLen);
      for (let i = 0; i < fromCurrent; i += 1) {
        retainedChunks[i] = current.chunks[firstRetainedIndex + i]!;
      }
      if (replacedFirst !== undefined) retainedChunks[0] = replacedFirst;
      for (let i = 0; i < appendedLen; i += 1) {
        retainedChunks[fromCurrent + i] = appended.chunks[i]!;
      }
    }
  }
  if (retainedChunks.length > MAX_TERMINAL_OUTPUT_CHUNKS) {
    retainedChunks = compactRetainedChunks(retainedChunks);
    const excessChunks = retainedChunks.length - MAX_TERMINAL_OUTPUT_CHUNKS;
    if (excessChunks > 0) {
      for (let i = 0; i < excessChunks; i += 1) {
        const chunk = retainedChunks[i]!;
        sequenceState = terminalSequenceStateAfter(sequenceState, chunk.data);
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
  const firstStartOffset = firstChunk?.startOffset ?? output.nextOffset;
  if (
    cursor.generation !== output.generation ||
    cursor.resetVersion !== output.resetVersion ||
    cursor.offset < firstStartOffset
  ) {
    const text = output.chunks.map((chunk) => chunk.data).join("");
    const start = terminalSequenceEnd(output.sequenceState, text);
    return {
      type: "reset",
      data: text.slice(start),
      cursor: {
        ...position,
        sequenceState: terminalSequenceStateAfter(output.sequenceState, text, 0, start),
      },
    };
  }

  // Appends and compaction preserve offset order, so unread chunks form a suffix.
  let firstUnread = output.chunks.length;
  let firstUnreadStartOffset = output.nextOffset;
  while (firstUnread > 0) {
    const index = firstUnread - 1;
    const chunk = output.chunks[index]!;
    const startOffset = index === 0 ? firstStartOffset : chunk.startOffset;
    if (!(startOffset + chunk.data.length > cursor.offset)) break;
    firstUnread = index;
    firstUnreadStartOffset = startOffset;
  }
  const unreadCount = output.chunks.length - firstUnread;
  let text = "";
  if (unreadCount === 1) {
    const only = output.chunks[firstUnread]!;
    const sliceStart = Math.max(0, cursor.offset - firstUnreadStartOffset);
    text = sliceStart === 0 ? only.data : only.data.slice(sliceStart);
  } else if (unreadCount > 1) {
    const parts = new Array<string>(unreadCount);
    const first = output.chunks[firstUnread]!;
    const sliceStart = Math.max(0, cursor.offset - firstUnreadStartOffset);
    parts[0] = sliceStart === 0 ? first.data : first.data.slice(sliceStart);
    for (let i = 1; i < unreadCount; i += 1) {
      parts[i] = output.chunks[firstUnread + i]!.data;
    }
    text = parts.join("");
  }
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
