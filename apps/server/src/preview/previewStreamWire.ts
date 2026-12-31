import type * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import type * as Socket from "effect/socket/Socket";

// The parts of the `/api/preview-stream/ws` wire that `/api/desktop-stream/ws` speaks too.

export const MAX_FRAME_WIDTH = 7680;
export const MAX_FRAME_HEIGHT = 4320;
export const DEFAULT_FRAME_WIDTH = 1280;
export const DEFAULT_FRAME_HEIGHT = 800;
/** Viewers ack every binary message and cannot decode an empty one, so its ack times the link. */
export const LATENCY_PROBE = new Uint8Array(0);
/** Clients older servers never told this keep reconnecting to change the cap. */
export const FRAME_CAP_SUPPORTED = JSON.stringify({ type: "frameCapSupported" });

const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
const textDecoder = new TextDecoder();

const intValue = (raw: unknown, fallback: number, max: number) => {
  // Only a number or its text: `Number` throws on an object whose `toString` is no function.
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  // Rounded first, so a fraction of a pixel is no size.
  const rounded = Math.round(value);
  return Number.isFinite(rounded) && rounded > 0 ? Math.min(rounded, max) : fallback;
};

export const intParam = (params: URLSearchParams, name: string, fallback: number, max: number) =>
  intValue(params.get(name), fallback, max);

const hasType = (message: unknown, type: string) =>
  typeof message === "object" && message !== null && "type" in message && message.type === type;

export const isAck = (message: unknown) => hasType(message, "ack");
export const isPause = (message: unknown) => hasType(message, "pause");
export const isResume = (message: unknown) => hasType(message, "resume");

export const asFrameCap = (message: unknown) =>
  typeof message === "object" &&
  message !== null &&
  "type" in message &&
  message.type === "frameCap" &&
  "maxWidth" in message &&
  "maxHeight" in message
    ? {
        maxWidth: intValue(message.maxWidth, 0, MAX_FRAME_WIDTH),
        maxHeight: intValue(message.maxHeight, 0, MAX_FRAME_HEIGHT),
      }
    : null;

export const parseMessage = (chunk: Uint8Array | string): unknown => {
  try {
    return JSON.parse(typeof chunk === "string" ? chunk : textDecoder.decode(chunk));
  } catch {
    return null;
  }
};

/**
 * `write` returns once a message is queued, so a viewer that stops reading would grow the
 * socket buffer without limit. Past the bound the viewer is disconnected instead.
 */
export const makeBoundedWriter = (transport: NodeNet.Socket, writer: Socket.Writer) => {
  const disconnectSlowViewer = Effect.sync(() => transport.destroy()).pipe(
    Effect.andThen(Effect.interrupt),
  );
  return (messages: Parameters<Socket.Writer["writeAll"]>[0]) =>
    Effect.suspend(() => {
      let bytes = 0;
      for (const data of messages) {
        bytes += (typeof data === "string" ? Buffer.byteLength(data) : data.byteLength) + 14;
      }
      if (transport.writableLength + bytes > MAX_SOCKET_BUFFER_BYTES) {
        return disconnectSlowViewer;
      }
      return writer.writeAll(messages);
    });
};
