import { WS_METHODS } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

// Old clients omit these; old servers ignore them.
export const SOCKET_FRAME_PARTS_QUERY_PARAM = "frameParts";
export const SOCKET_ACK_WINDOW_QUERY_PARAM = "ackWindow";
export const DEFAULT_SOCKET_ACK_WINDOW = 4;
export const MAX_SOCKET_ACK_WINDOW = 4;
// Byte-windowed streams enforce a 64 KiB cap and stay 1-for-1 on Ack across client and server.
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

// No JSON message starts with a record separator. It marks every part but the last.
const PART_PREFIX = "\u001e";

// The RPC client only counts frames that decode to messages as liveness, and
// ignores pongs, so each held-back part reads to it as one.
const PART_RECEIVED_FRAME = '{"_tag":"Pong"}';

// Only the server splits frames. Mobile imports this module to join them.
let frameEncoder: TextEncoder | undefined;
let defaultPartBuffer: Uint8Array | undefined;

/** Splits on the UTF-8 size the frame has on the wire, never inside a surrogate pair. */
export function splitSocketFrame(
  frame: string,
  partBytes = SOCKET_FRAME_PART_BYTES,
): Arr.NonEmptyReadonlyArray<string> {
  // UTF-8 spends at most 3 bytes on a UTF-16 code unit.
  if (frame.length * 3 <= partBytes) return [frame];
  const capacity = partBytes - PART_PREFIX.length;
  const encoder = (frameEncoder ??= new TextEncoder());
  const buffer =
    partBytes === SOCKET_FRAME_PART_BYTES
      ? (defaultPartBuffer ??= new Uint8Array(capacity))
      : new Uint8Array(capacity);
  const parts: Array<string> = [];
  let start = 0;
  while ((frame.length - start) * 3 > capacity) {
    const { read, written } = encoder.encodeInto(frame.slice(start, start + capacity), buffer);
    let end = start + read;
    // Node can stop a few bytes early even when the next code point fits.
    let remaining = capacity - written;
    while (remaining > 0 && end < frame.length) {
      const code = frame.codePointAt(end)!;
      const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
      if (size > remaining) break;
      remaining -= size;
      end += size === 4 ? 2 : 1;
    }
    if (end === start) throw new RangeError("Socket part cannot fit the next code point");
    if (end === frame.length) break;
    parts.push(PART_PREFIX + frame.slice(start, end));
    start = end;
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
      let pending = "";
      const join = (frame: string | Uint8Array) => {
        if (typeof frame !== "string") return frame;
        if (frame.startsWith(PART_PREFIX)) {
          pending += frame.slice(PART_PREFIX.length);
          return PART_RECEIVED_FRAME;
        }
        if (pending === "") return frame;
        const whole = pending + frame;
        pending = "";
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
