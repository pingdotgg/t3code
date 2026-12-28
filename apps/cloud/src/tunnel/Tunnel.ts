/**
 * The cloud's end of one host connection. Every proxied request and WebSocket is a stream with its
 * own credit each way, so a slow download holds up only itself.
 */
// oxlint-disable effecttsgo/node-builtin-import -- bridges Node sockets, whose streams already carry backpressure.
import * as NodeStream from "node:stream";

import {
  CABRICODE_TUNNEL_CHUNK_BYTES,
  CABRICODE_TUNNEL_CLOSE,
  CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES,
  type CabriCodeTunnelFrame,
  decodeCabriCodeTunnelFrame,
  encodeCabriCodeTunnelFrame,
  sendableCabriCodeTunnelClose,
} from "@t3tools/contracts/cabricodeTunnel";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { RawData, WebSocket } from "ws";

/** A stream nobody can open more of: past this a host is overloaded or being flooded. */
const MAX_STREAMS = 1_000;
/** Of those, kept for the cloud's own requests, so visitors cannot make a machine look offline. */
const RESERVED_STREAMS = 16;
/** Frames that arrived before the visitor's own handshake was done. */
const MAX_EARLY_FRAMES = 256;
/**
 * What may wait for a visitor who does not read. The window bounds the bytes, but empty frames cost
 * no credit, and thousands of them hold far more memory than the two bytes each one counts for.
 */
const MAX_VISITOR_BUFFERED_BYTES = 16 * 1024 * 1024;
const MAX_VISITOR_UNSENT_FRAMES = 16_384;

/** In `pendingRevocations`: everyone the machine gave a session to, except its owner. */
export const ALL_GRANTEES = "all-grantees";
/** The same because a machine connected, not because access ended: devices awaiting approval stay. */
export const RECONNECTED = "reconnected";

type Frame<Type extends CabriCodeTunnelFrame["type"]> = Extract<
  CabriCodeTunnelFrame,
  { readonly type: Type }
>;
type HttpOpen = Omit<Frame<"http.open">, "type" | "streamId">;
type WsOpen = Omit<Frame<"ws.open">, "type" | "streamId">;
type HttpResponse = Omit<Frame<"http.response">, "type" | "streamId">;

export class TunnelStreamError extends Schema.TaggedError<TunnelStreamError>()(
  "TunnelStreamError",
  {
    code: Schema.Literals([
      // The host's own `http.abort` codes.
      "canceled",
      "origin_unreachable",
      "timed_out",
      "internal_error",
      "tunnel_closed",
      "too_many_streams",
      "invalid_request",
    ]),
  },
) {
  override get message(): string {
    return `Tunnel stream ended: ${this.code}`;
  }
}

class ProtocolError extends Schema.TaggedError<ProtocolError>()("ProtocolError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

interface StreamHandler {
  readonly onFrame: (frame: CabriCodeTunnelFrame) => void;
  /** The connection is gone; nothing can be sent any more. */
  readonly onTunnelClosed: () => void;
}

/**
 * Sends messages in order, in chunks, pausing whenever the peer has granted no more credit. `emit`
 * gets `done` with the last piece and calls it once the socket took it: a host can grant credit
 * without reading, and the bytes would pile up here.
 */
const makeSender = () => {
  let credit = CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES;
  let offset = 0;
  let pumping = false;
  const queue: Array<{
    readonly data: Uint8Array;
    readonly emit: (piece: Uint8Array, final: boolean, done?: () => void) => void;
    readonly done: () => void;
  }> = [];
  const pump = () => {
    if (pumping) return;
    pumping = true;
    for (let job = queue[0]; job; job = queue[0]) {
      const left = job.data.byteLength - offset;
      if (left > 0 && credit === 0) break;
      const size = Math.min(CABRICODE_TUNNEL_CHUNK_BYTES, credit, left);
      const piece = job.data.subarray(offset, offset + size);
      credit -= size;
      offset += size;
      if (size < left) {
        job.emit(piece, false);
        continue;
      }
      queue.shift();
      offset = 0;
      job.emit(piece, true, job.done);
    }
    pumping = false;
  };
  return {
    grant: (bytes: number) => {
      credit += bytes;
      pump();
    },
    send: (job: (typeof queue)[number]) => {
      queue.push(job);
      pump();
    },
  };
};

/** Counts what the peer may still send, and grants bytes back once they were passed on. */
const makeReceiver = (grant: (credit: number) => void) => {
  let credit = CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES;
  return {
    received: (bytes: number) => {
      credit -= bytes;
      if (credit < 0) throw new ProtocolError({ detail: "The host sent more than its window" });
    },
    consumed: (bytes: number) => {
      if (bytes === 0) return;
      credit += bytes;
      grant(bytes);
    },
  };
};

/** Write the request body, read the response body. Destroying it cancels the request. */
export class HttpTunnelStream extends NodeStream.Duplex implements StreamHandler {
  readonly response: Promise<HttpResponse>;
  readonly #sender = makeSender();
  readonly #receiver;
  readonly #streamId;
  readonly #send;
  readonly #forget;
  #settle!: { resolve: (response: HttpResponse) => void; reject: (error: Error) => void };
  #unread = 0;
  #sentEnd = false;
  #receivedEnd = false;

  constructor(streamId: number, send: Tunnel["send"], forget: () => void) {
    super();
    this.#forget = forget;
    this.#streamId = streamId;
    this.#send = send;
    this.#receiver = makeReceiver((credit) => send({ type: "window", streamId, credit }));
    this.response = new Promise((resolve, reject) => {
      this.#settle = { resolve, reject };
    });
    // Callers watch `response` and the pipe; without listeners either failure ends the process.
    this.response.catch(() => {});
    this.on("error", () => {});
  }

  onFrame(frame: CabriCodeTunnelFrame): void {
    switch (frame.type) {
      case "http.response":
        return this.#settle.resolve(frame);
      case "http.chunk":
        this.#receiver.received(frame.data.byteLength);
        this.#unread += frame.data.byteLength;
        if (this.push(frame.data)) this._read();
        return;
      case "http.end":
        this.#receivedEnd = true;
        this.push(null);
        return;
      case "http.abort":
        return this.#fail(new TunnelStreamError({ code: frame.code }));
      case "window":
        return this.#sender.grant(frame.credit);
      default:
        throw new ProtocolError({ detail: `Unexpected ${frame.type} on an HTTP stream` });
    }
  }

  onTunnelClosed(): void {
    this.#fail(new TunnelStreamError({ code: "tunnel_closed" }));
  }

  #fail(error: TunnelStreamError) {
    this.#sentEnd = this.#receivedEnd = true;
    this.destroy(error);
  }

  override _read(): void {
    const consumed = this.#unread;
    this.#unread = 0;
    this.#receiver.consumed(consumed);
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.#sender.send({
      data: chunk,
      emit: (data, _final, sent) =>
        this.#send({ type: "http.chunk", streamId: this.#streamId, data }, sent),
      done,
    });
  }

  override _final(done: () => void): void {
    this.#sentEnd = true;
    this.#send({ type: "http.end", streamId: this.#streamId });
    done();
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    this.#forget();
    if (!this.#sentEnd || !this.#receivedEnd) {
      this.#send({ type: "http.abort", streamId: this.#streamId, code: "canceled" });
    }
    this.#settle.reject(error ?? new TunnelStreamError({ code: "canceled" }));
    done(error);
  }
}

const toBytes = (data: RawData): Uint8Array =>
  Array.isArray(data)
    ? Buffer.concat(data)
    : data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : data;

export type WebSocketOutcome =
  /** `bridge` joins the accepted visitor to the stream. Call it at once, or `cancel`. */
  | {
      readonly type: "opened";
      readonly protocol: string | null;
      readonly bridge: (visitor: WebSocket) => void;
      readonly cancel: () => void;
    }
  | { readonly type: "refused"; readonly stream: HttpTunnelStream };

export class Tunnel {
  readonly generation: number;
  /**
   * Whose sessions the machine has yet to confirm as ended: user ids, or one of the above. It may
   * have missed some while it was offline, so every connection starts by ending them all.
   */
  readonly pendingRevocations = new Set<string>([RECONNECTED]);
  readonly #visitors = Promise.withResolvers<void>();
  /** Settles once visitors may use the tunnel, or it closed. Before, a revoked session may work. */
  readonly visitorsAdmitted = this.#visitors.promise;
  readonly #socket: WebSocket;
  readonly #streams = new Map<number, StreamHandler>();
  #lastStreamId = 0;
  #heardFrom = true;

  constructor(socket: WebSocket, generation: number) {
    this.#socket = socket;
    this.generation = generation;
    socket.on("message", (data) => {
      this.#heardFrom = true;
      try {
        this.#receive(Result.getOrThrow(decodeCabriCodeTunnelFrame(toBytes(data))));
      } catch {
        this.close("protocolError");
      }
    });
    // `ws` reports a broken connection here and then closes.
    socket.on("error", () => {});
    socket.on("close", () => this.#endStreams());
  }

  admitVisitors(): void {
    this.#visitors.resolve();
  }

  /** True when the host was heard from since the last call. */
  checkAlive(): boolean {
    const alive = this.#heardFrom;
    this.#heardFrom = false;
    return alive;
  }

  close(reason: keyof typeof CABRICODE_TUNNEL_CLOSE): void {
    // At once: a revoked host must not finish what it was sending.
    this.#endStreams();
    this.#socket.close(CABRICODE_TUNNEL_CLOSE[reason], reason);
  }

  terminate(): void {
    this.#socket.terminate();
  }

  /** Calls `sent` once the frame left this process, or was dropped with the connection. */
  readonly send = (frame: CabriCodeTunnelFrame, sent?: () => void): void => {
    if (this.#socket.readyState !== this.#socket.OPEN) return sent?.();
    const bytes = encodeCabriCodeTunnelFrame(frame);
    if (Result.isFailure(bytes)) throw new TunnelStreamError({ code: "invalid_request" });
    this.#socket.send(bytes.success, () => sent?.());
  };

  /** Throws `TunnelStreamError` when the request cannot be carried. */
  openHttp(request: HttpOpen, from: "visitor" | "cloud" = "visitor"): HttpTunnelStream {
    return this.#open((streamId, forget) => {
      const stream = new HttpTunnelStream(streamId, this.send, forget);
      this.send({ type: "http.open", streamId, ...request });
      return stream;
    }, from);
  }

  openWebSocket(request: WsOpen): Promise<WebSocketOutcome> {
    return new Promise((resolve, reject) => {
      this.#open((streamId, forget) => {
        this.send({ type: "ws.open", streamId, ...request });
        return {
          onFrame: (frame) => {
            if (frame.type === "ws.opened") {
              return resolve({
                type: "opened",
                protocol: frame.protocol,
                ...this.#bridge(streamId),
              });
            }
            if (frame.type === "http.abort") {
              forget();
              return reject(new TunnelStreamError({ code: frame.code }));
            }
            if (frame.type !== "http.response") {
              throw new ProtocolError({
                detail: `Unexpected ${frame.type} before the WebSocket opened`,
              });
            }
            const stream = new HttpTunnelStream(streamId, this.send, forget);
            stream.end();
            this.#streams.set(streamId, stream);
            stream.onFrame(frame);
            resolve({ type: "refused", stream });
          },
          onTunnelClosed: () => reject(new TunnelStreamError({ code: "tunnel_closed" })),
        };
      });
    });
  }

  #bridge(streamId: number) {
    const sender = makeSender();
    const receiver = makeReceiver((credit) => this.send({ type: "window", streamId, credit }));
    const early: Array<CabriCodeTunnelFrame> = [];
    let visitor: WebSocket | undefined;
    let unsentFrames = 0;
    const stop = (code: number) => {
      visitor?.close(code);
      visitor?.terminate();
    };
    /** Ends a stream whose host sends more than its visitor takes. */
    const overflow = () => {
      this.#streams.delete(streamId);
      early.length = 0;
      this.send({ type: "http.abort", streamId, code: "canceled" });
      // 1013 tells the client to try again later.
      stop(1013);
    };
    const deliver = (to: WebSocket, frame: CabriCodeTunnelFrame) => {
      switch (frame.type) {
        case "ws.frame":
          unsentFrames += 1;
          to.send(frame.data, { binary: frame.binary, fin: frame.final }, () => {
            unsentFrames -= 1;
            receiver.consumed(frame.data.byteLength);
          });
          if (
            unsentFrames > MAX_VISITOR_UNSENT_FRAMES ||
            to.bufferedAmount > MAX_VISITOR_BUFFERED_BYTES
          ) {
            overflow();
          }
          return;
        case "ws.close":
          this.#streams.delete(streamId);
          to.close(...sendableCabriCodeTunnelClose(frame.code, frame.reason));
          return;
        case "http.abort":
          this.#streams.delete(streamId);
          to.close(1011);
          return;
        case "window":
          return sender.grant(frame.credit);
        default:
          throw new ProtocolError({ detail: `Unexpected ${frame.type} on a WebSocket stream` });
      }
    };
    this.#streams.set(streamId, {
      onFrame: (frame) => {
        if (frame.type === "ws.frame") receiver.received(frame.data.byteLength);
        // The host may speak before the visitor's own handshake is done.
        if (visitor) deliver(visitor, frame);
        else if (early.push(frame) > MAX_EARLY_FRAMES) overflow();
      },
      // 1012 tells the client to reconnect.
      onTunnelClosed: () => stop(1012),
    });
    return {
      cancel: () => {
        if (this.#streams.delete(streamId)) {
          this.send({ type: "http.abort", streamId, code: "canceled" });
        }
      },
      bridge: (accepted: WebSocket) => {
        if (!this.#streams.has(streamId)) return accepted.close(1012);
        visitor = accepted;
        // Messages that were already read still arrive after a pause.
        let unsentMessages = 0;
        accepted.on("message", (data, binary) => {
          unsentMessages += 1;
          accepted.pause();
          sender.send({
            data: toBytes(data),
            emit: (piece, final, sent) =>
              this.send({ type: "ws.frame", streamId, binary, final, data: piece }, sent),
            done: () => {
              unsentMessages -= 1;
              if (unsentMessages === 0) accepted.resume();
            },
          });
        });
        accepted.on("error", () => {});
        accepted.on("close", (code, reason) => {
          if (!this.#streams.has(streamId)) return;
          // Queued behind the messages still waiting for credit.
          sender.send({
            data: new Uint8Array(),
            emit: () => {
              this.send({ type: "ws.close", streamId, code, reason: reason.toString() });
              this.#streams.delete(streamId);
            },
            done: () => {},
          });
        });
        for (const frame of early.splice(0)) deliver(accepted, frame);
      },
    };
  }

  #open<S extends StreamHandler>(
    make: (streamId: number, forget: () => void) => S,
    from: "visitor" | "cloud" = "visitor",
  ): S {
    if (this.#socket.readyState !== this.#socket.OPEN)
      throw new TunnelStreamError({ code: "tunnel_closed" });
    if (this.#streams.size >= MAX_STREAMS - (from === "cloud" ? 0 : RESERVED_STREAMS))
      throw new TunnelStreamError({ code: "too_many_streams" });
    const streamId = (this.#lastStreamId = (this.#lastStreamId % 0xffff_ffff) + 1);
    const stream = make(streamId, () => this.#streams.delete(streamId));
    this.#streams.set(streamId, stream);
    return stream;
  }

  #receive(frame: CabriCodeTunnelFrame): void {
    if (!("streamId" in frame)) {
      if (frame.type === "ping") this.send({ type: "pong" });
      if (frame.type !== "welcome") return;
    }
    if (frame.type === "welcome" || frame.type === "http.open" || frame.type === "ws.open") {
      throw new ProtocolError({ detail: `A host may not send ${frame.type}` });
    }
    // A frame for a stream this side already ended was sent before the host knew.
    this.#streams.get(frame.streamId)?.onFrame(frame);
  }

  #endStreams(): void {
    const streams = [...this.#streams.values()];
    this.#streams.clear();
    for (const stream of streams) stream.onTunnelClosed();
    this.admitVisitors();
  }
}
