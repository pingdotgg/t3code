/**
 * Forwards tunnel streams to this server's own listener. Plain node streams and callbacks: each
 * request keeps its raw header order and bytes, and pausing a source is what flow control needs.
 */
import {
  TUNNEL_FRAME,
  TUNNEL_INITIAL_WINDOW_BYTES,
  TUNNEL_MAX_DATA_BYTES,
  TunnelOpen,
} from "@t3tools/contracts/teamRelayTunnel";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's client has no raw upgrades or per-chunk backpressure.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the type of node's own responses and sockets.
import type * as NodeStream from "node:stream";

import { decodeFrame, encodeFrame, encodeJsonFrame, encodeWindowFrame } from "./tunnelFrames.ts";

/** Twice what the relay allows, as it can count a stream closed a moment before this side does. */
export const MAX_STREAMS = 256;

type HeaderList = ReadonlyArray<readonly [string, string]>;

interface TunnelStream {
  readonly data: (payload: Buffer) => void;
  readonly end: () => void;
  readonly window: (bytes: number) => void;
  readonly destroy: () => void;
}

const decodeOpen = Schema.decodeUnknownOption(Schema.fromJsonString(TunnelOpen));

const FORWARDED_HEADERS = new Set(["x-forwarded-proto", "x-forwarded-for", "x-forwarded-prefix"]);
/** They describe one connection, and node frames the next one itself. */
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const without = (headers: HeaderList, names: ReadonlySet<string>): Array<[string, string]> =>
  headers.flatMap(([name, value]) => (names.has(name.toLowerCase()) ? [] : [[name, value]]));

const requestHeaders = (open: TunnelOpen): ReadonlyArray<string> => {
  const headers = without(without(open.headers, FORWARDED_HEADERS), HOP_BY_HOP_HEADERS);
  // The relay drops these too, so what they said has to be said again to the listener.
  if (open.upgrade) headers.push(["connection", "Upgrade"], ["upgrade", "websocket"]);
  // Any method: node writes a GET's body unframed, and the listener would read it as a new request.
  else if (!headers.some(([name]) => name.toLowerCase() === "content-length"))
    headers.push(["transfer-encoding", "chunked"]);
  headers.push(
    ["x-forwarded-proto", "https"],
    ["x-forwarded-for", open.clientIp],
    ["x-forwarded-prefix", open.prefix],
  );
  return headers.flat();
};

const pairs = (raw: ReadonlyArray<string>): Array<[string, string]> =>
  Array.from({ length: raw.length / 2 }, (_, index) => [raw[index * 2]!, raw[index * 2 + 1]!]);

/** Sends `source` as DATA then END, reading no more of it than the relay gave credit for. */
const makeSender = (
  source: NodeStream.Readable,
  streamId: number,
  send: (frame: Buffer) => void,
  initialCredit: number,
) => {
  let credit = initialCredit;
  let pending: Buffer | null = null;
  const flush = () => {
    while (pending !== null && credit > 0) {
      const size = Math.min(pending.byteLength, credit, TUNNEL_MAX_DATA_BYTES);
      send(encodeFrame(TUNNEL_FRAME.data, streamId, pending.subarray(0, size)));
      credit -= size;
      pending = size === pending.byteLength ? null : pending.subarray(size);
    }
  };
  source.on("data", (chunk: Buffer) => {
    pending = chunk;
    flush();
    if (pending !== null || credit === 0) source.pause();
  });
  source.on("end", () => send(encodeFrame(TUNNEL_FRAME.end, streamId)));
  return {
    window: (bytes: number) => {
      credit += bytes;
      flush();
      if (pending === null && credit > 0) source.resume();
    },
  };
};

export interface TunnelForwarder {
  /** Handles one message from the relay. */
  readonly receive: (message: Buffer) => void;
  /** Drops every open stream, for when the tunnel itself is gone. */
  readonly close: () => void;
}

export const makeTunnelForwarder = (options: {
  readonly host: string;
  readonly port: number;
  readonly send: (frame: Buffer) => void;
}): TunnelForwarder => {
  const { host, port, send } = options;
  const streams = new Map<number, TunnelStream>();

  const reset = (streamId: number, reason: string) => {
    const stream = streams.get(streamId);
    streams.delete(streamId);
    send(encodeJsonFrame(TUNNEL_FRAME.reset, streamId, { reason }));
    stream?.destroy();
  };

  const openStream = (streamId: number, open: TunnelOpen) => {
    const request = NodeHttp.request({
      host,
      port,
      method: open.method,
      path: open.path,
      headers: requestHeaders(open),
      agent: false,
    });
    let target: NodeJS.WritableStream = request;
    let source: NodeStream.Readable | null = null;
    let sender: ReturnType<typeof makeSender> | null = null;
    /** Credit the relay gave before there was anything to send. */
    let credit = TUNNEL_INITIAL_WINDOW_BYTES;
    /** What arrived for an upgrade the listener hasn't accepted yet. */
    let waiting: { readonly chunks: Buffer[]; ended: boolean } | null = open.upgrade
      ? { chunks: [], ended: false }
      : null;
    const isOpen = () => streams.get(streamId) === stream;

    const write = (payload: Buffer) => {
      target.write(payload, (error) => {
        if (!error && isOpen()) send(encodeWindowFrame(streamId, payload.byteLength));
      });
    };
    const stream: TunnelStream = {
      data: (payload) => {
        if (payload.byteLength === 0) return;
        if (waiting !== null) waiting.chunks.push(payload);
        else write(payload);
      },
      end: () => {
        if (waiting !== null) waiting.ended = true;
        else target.end();
      },
      window: (bytes) => {
        if (sender !== null) sender.window(bytes);
        else credit += bytes;
      },
      destroy: () => {
        source?.destroy();
        request.destroy();
      },
    };
    streams.set(streamId, stream);

    const answer = (response: NodeHttp.IncomingMessage, body: NodeStream.Readable) => {
      const headers = without(pairs(response.rawHeaders), HOP_BY_HOP_HEADERS);
      send(encodeJsonFrame(TUNNEL_FRAME.head, streamId, { status: response.statusCode, headers }));
      source = body;
      sender = makeSender(body, streamId, send, credit);
      // The close that follows says whether everything was sent.
      body.on("error", () => undefined);
      body.on("close", () => {
        if (!isOpen()) return;
        if (!body.readableEnded) return reset(streamId, "The server closed the connection.");
        streams.delete(streamId);
        request.destroy();
      });
    };

    request.on("error", () => {
      // An early answer can close the upload; the answer itself still counts.
      if (isOpen() && sender === null) reset(streamId, "The server could not answer.");
    });
    request.on("response", (response) => answer(response, response));
    request.on("upgrade", (response, socket, head) => {
      if (!isOpen()) return void socket.destroy();
      if (head.byteLength > 0) socket.unshift(head);
      target = socket;
      answer(response, socket);
      const early = waiting;
      waiting = null;
      for (const chunk of early?.chunks ?? []) write(chunk);
      if (early?.ended) socket.end();
    });
    if (open.upgrade) request.end();
    else request.flushHeaders();
  };

  const receive = (message: Buffer) => {
    const frame = decodeFrame(message);
    if (frame === null) return;
    const { streamId, payload } = frame;
    if (frame.type === TUNNEL_FRAME.open) {
      if (streams.size >= MAX_STREAMS) return reset(streamId, "Too many requests are open.");
      const open = decodeOpen(payload.toString("utf8"));
      if (Option.isNone(open)) return reset(streamId, "The request was not understood.");
      try {
        openStream(streamId, open.value);
      } catch {
        // Node throws on a method, path or header that isn't valid HTTP.
        reset(streamId, "The request was not valid HTTP.");
      }
      return;
    }
    const stream = streams.get(streamId);
    if (stream === undefined) return;
    switch (frame.type) {
      case TUNNEL_FRAME.data:
        return stream.data(payload);
      case TUNNEL_FRAME.end:
        return stream.end();
      case TUNNEL_FRAME.window:
        if (payload.byteLength === 4) stream.window(payload.readUInt32BE(0));
        return;
      case TUNNEL_FRAME.reset:
        streams.delete(streamId);
        return stream.destroy();
    }
  };

  return {
    receive,
    close: () => {
      const open = [...streams.values()];
      streams.clear();
      for (const stream of open) stream.destroy();
    },
  };
};
