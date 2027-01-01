import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

// Old clients omit these; old servers ignore them.
export const SOCKET_FRAME_PARTS_QUERY_PARAM = "frameParts";
export const SOCKET_ACK_WINDOW_QUERY_PARAM = "ackWindow";
export const DEFAULT_SOCKET_ACK_WINDOW = 4;
export const MAX_SOCKET_ACK_WINDOW = 4;
// Byte-windowed streams cap the bytes in flight and stay 1-for-1 on Ack across client and server.
export const SOCKET_BYTE_WINDOWED_STREAMS: ReadonlySet<string> = new Set([
  WS_METHODS.terminalAttach,
  WS_METHODS.terminalObserve,
]);

// WebSocket messages arrive whole. At 4,000 bytes/s each part takes about
// 12 seconds, leaving margin before the client's 15-second liveness timeout.
export const SOCKET_FRAME_PART_BYTES = 48 * 1024;

export function parseSocketAckWindow(value: string | null | undefined): number {
  if (value === null || value === undefined || !/^\d+$/.test(value)) return 1;
  const parsed = Number.parseInt(value, 10);
  return Math.max(1, Math.min(parsed, MAX_SOCKET_ACK_WINDOW));
}

function isSurrogatePairAt(text: string, index: number, code: number): boolean {
  if (code < 0xd800 || code > 0xdbff || index + 1 >= text.length) return false;
  const next = text.charCodeAt(index + 1);
  return next >= 0xdc00 && next <= 0xdfff;
}

// No JSON message starts with a record separator. It marks every part but the last.
const PART_PREFIX = "\u001e";
const LONG_ASCII_RUN = 16;
const HAS_NON_ASCII = /[^\0-\x7f]/;

/** Every part of a split message but its last. */
export const isSocketFramePart = (frame: string): boolean => frame.startsWith(PART_PREFIX);

// The RPC client only counts frames that decode to messages as liveness, and
// ignores pongs, so each held-back part reads to it as one.
const PART_RECEIVED_FRAME = '{"_tag":"Pong"}';

// Hand-scans a little further first, so a run that ends soon after the
// threshold never pays for a regex call that would skip nothing.
function asciiRunEnd(frame: string, index: number, nonAscii: RegExp): number {
  const scanEnd = Math.min(frame.length, index + LONG_ASCII_RUN);
  let end = index + 1;
  while (end < scanEnd && frame.charCodeAt(end) < 0x80) end++;
  if (end < scanEnd || end === frame.length) return end;
  nonAscii.lastIndex = end;
  return nonAscii.test(frame) ? nonAscii.lastIndex - 1 : frame.length;
}

/** Splits on the UTF-8 size the frame has on the wire, never inside a surrogate pair. */
export function splitSocketFrame(
  frame: string,
  partBytes = SOCKET_FRAME_PART_BYTES,
): Arr.NonEmptyReadonlyArray<string> {
  // UTF-8 spends at most 3 bytes on a UTF-16 code unit.
  if (frame.length * 3 <= partBytes) return [frame];
  const payload = partBytes - PART_PREFIX.length;
  // Pure ASCII frames map 1:1 from UTF-16 code units to UTF-8 bytes, avoiding per-char scans
  // for both 16-48 KiB single-part JSON frames and large multi-part ASCII snapshots/diffs.
  if (Number.isInteger(payload) && payload > 0 && !HAS_NON_ASCII.test(frame)) {
    if (frame.length <= partBytes) return [frame];
    const parts: Array<string> = [];
    let start = 0;
    while (frame.length - start > partBytes) {
      parts.push(PART_PREFIX + frame.slice(start, start + payload));
      start += payload;
    }
    return Arr.append(parts, frame.slice(start));
  }
  const parts: Array<string> = [];
  let start = 0;
  let index = 0;
  const nonAscii = Number.isInteger(payload) && payload > 0 ? /[^\0-\x7f]/g : null;
  // Short ASCII runs stay in the byte loop, so dense non-Latin text never pays for a
  // regex call. 0 (never reached by the counter) disables the skip; Infinity would
  // turn the hot comparison into a float one.
  const longRun = nonAscii === null ? 0 : LONG_ASCII_RUN;
  let bytes = PART_PREFIX.length;
  while (index < frame.length) {
    let run = 0;
    while (index < frame.length) {
      const code = frame.charCodeAt(index);
      let size = 1;
      if (code < 0x80) {
        if (++run === longRun) break;
      } else {
        run = 0;
        size = isSurrogatePairAt(frame, index, code) ? 4 : code < 0x800 ? 2 : 3;
      }
      if (bytes + size > partBytes) {
        parts.push(PART_PREFIX + frame.slice(start, index));
        start = index;
        bytes = PART_PREFIX.length;
      }
      bytes += size;
      index += size === 4 ? 2 : 1;
    }
    if (nonAscii === null || index >= frame.length) break;
    const runStart = index;
    index = asciiRunEnd(frame, index, nonAscii);
    const splitAt = runStart + Math.max(0, partBytes - bytes);
    if (splitAt >= index) {
      bytes += index - runStart;
      continue;
    }
    parts.push(PART_PREFIX + frame.slice(start, splitAt));
    start = splitAt;
    while (start + payload < index) {
      parts.push(PART_PREFIX + frame.slice(start, start + payload));
      start += payload;
    }
    bytes = PART_PREFIX.length + (index - start);
  }
  return Arr.append(parts, frame.slice(start));
}

/** Server side: sends string frames longer than one part as consecutive parts. */
export function splitLargeSocketFrames(socket: Socket.Socket): Socket.Socket {
  const split = (chunk: string | Uint8Array): Arr.NonEmptyReadonlyArray<string | Uint8Array> =>
    typeof chunk === "string" ? splitSocketFrame(chunk) : [chunk];
  return Socket.make({
    reader: socket.reader,
    writer: Effect.map(socket.writer, (writer) => ({
      write: (chunk) =>
        typeof chunk === "string" ? writer.writeAll(splitSocketFrame(chunk)) : writer.write(chunk),
      writeAll: (chunks) => writer.writeAll(Arr.flatMap(chunks, split)),
    })),
  });
}

/** Client side: joins parts back into whole frames. */
export function joinSocketFrameParts(socket: Socket.Socket): Socket.Socket {
  return Socket.make({
    reader: Effect.map(socket.reader, (reader) => {
      const pendingParts: Array<string> = [];
      const join = (frame: string | Uint8Array) => {
        if (typeof frame !== "string") return frame;
        if (isSocketFramePart(frame)) {
          pendingParts.push(frame.slice(PART_PREFIX.length));
          return PART_RECEIVED_FRAME;
        }
        if (pendingParts.length === 0) return frame;
        pendingParts.push(frame);
        const whole = pendingParts.join("");
        pendingParts.length = 0;
        return whole;
      };
      return {
        upgrade: reader.upgrade,
        pull: Effect.map(reader.pull, Arr.map(join)),
      };
    }),
    writer: socket.writer,
  });
}
