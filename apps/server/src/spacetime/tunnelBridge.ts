import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import * as Socket from "effect/socket/Socket";
import {
  type Frame,
  FrameKind,
  joinPieces,
  makeReorderer,
  RequestHead,
  ResponseHead,
  SocketClose,
  SocketMessageMeta,
  SocketOpen,
  splitPieces,
} from "@t3tools/spacetime-tunnel/protocol";
import type { SpacetimeTunnelSendError } from "@t3tools/spacetime-tunnel/spacetime";

/** Reducer calls one stream keeps in flight; each waits a database round trip. */
const IN_FLIGHT = 32;
const EMPTY = new Uint8Array(0);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Hop-by-hop headers belong to each connection, and the forwarding headers are this bridge's to
// set: a client could otherwise claim any address or origin. Without `accept-encoding` the server
// answers uncompressed, which the client can hand straight to its own `Response`.
const decodeRequestHead = Schema.decodeEffect(RequestHead);
const encodeResponseHead = Schema.encodeEffect(ResponseHead);
const decodeSocketOpen = Schema.decodeEffect(SocketOpen);
const decodeSocketClose = Schema.decodeEffect(SocketClose);
const encodeSocketClose = Schema.encodeEffect(SocketClose);
const decodeSocketMessageMeta = Schema.decodeUnknownEffect(SocketMessageMeta);

const DROPPED_REQUEST_HEADERS = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "forwarded",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);
const DROPPED_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding"]);

const forwardedHeaders = (headers: Readonly<Record<string, string>>, host: string) => {
  const forwarded: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) forwarded[name] = value;
  }
  forwarded.host = host;
  forwarded["x-forwarded-proto"] = "https";
  return forwarded;
};

// `ws` refuses to send any other code, and a refused close would leave the socket open.
const sendableCloseCode = (code: number) =>
  code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;

type Send = (
  kind: number,
  meta?: string,
  data?: Uint8Array,
) => Effect.Effect<void, SpacetimeTunnelSendError>;

const resetReason = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return typeof error === "object" && error !== null && "_tag" in error
    ? String(error._tag)
    : "failed";
};

/**
 * Replays a tunnel's streams against this server's own listener, the way `cloudflared` does for
 * T3 Connect: each request and WebSocket a client sends through the tunnel database is made again
 * on loopback, and the answers go back as frames. Runs until `frames` ends.
 */
export const serveTunnelFrames = Effect.fn("SpacetimeTunnelHost.serveFrames")(function* (options: {
  readonly frames: Stream.Stream<Frame>;
  readonly send: (frame: Frame) => Effect.Effect<void, SpacetimeTunnelSendError>;
  /** Where this server listens, such as `http://127.0.0.1:3773`. */
  readonly localOrigin: string;
  /** The host clients address through the tunnel; see `tunnelOrigin`. */
  readonly virtualHost: string;
}) {
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const handlers = yield* FiberMap.make<bigint, void>();
  const inboxes = new Map<bigint, Queue.Queue<Frame, Cause.Done>>();
  const reorderer = makeReorderer();
  const socketOrigin = options.localOrigin.replace(/^http/, "ws");

  const senderFor = (stream: bigint): Send => {
    let seq = 0;
    // The sequence number is taken when the frame is made, so frames made in order stay in
    // order even while several calls are in flight.
    return (kind: number, meta = "", data: Uint8Array = EMPTY) =>
      options.send({ stream, seq: seq++, kind, meta, data });
  };

  const sendPieces = <E>(
    send: Send,
    kind: number,
    pieces: Stream.Stream<readonly [string, Uint8Array], E>,
  ): Effect.Effect<void, E | SpacetimeTunnelSendError> =>
    pieces.pipe(
      Stream.mapEffect(([meta, data]) => send(kind, meta, data), { concurrency: IN_FLIGHT }),
      Stream.runDrain,
    );

  const forwardRequest = Effect.fn("SpacetimeTunnelHost.forwardRequest")(function* (
    send: Send,
    head: typeof RequestHead.Type,
    inbox: Queue.Queue<Frame, Cause.Done>,
  ) {
    if (!HttpMethod.isHttpMethod(head.method) || !head.path.startsWith("/")) {
      return yield* send(FrameKind.reset, "bad_request");
    }
    const contentLength = Number(head.headers["content-length"]);
    const request = HttpClientRequest.make(head.method)(`${options.localOrigin}${head.path}`).pipe(
      HttpClientRequest.setHeaders(forwardedHeaders(head.headers, options.virtualHost)),
      head.method === "GET" || head.method === "HEAD"
        ? (request) => request
        : HttpClientRequest.bodyStream(
            Stream.fromQueue(inbox).pipe(Stream.map((frame) => frame.data)),
            {
              contentType: head.headers["content-type"],
              ...(Number.isSafeInteger(contentLength) ? { contentLength } : {}),
            },
          ),
    );
    const response = yield* httpClient.execute(request);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) {
      if (!DROPPED_RESPONSE_HEADERS.has(name)) headers[name] = value;
    }
    yield* send(
      FrameKind.responseHead,
      yield* encodeResponseHead({ status: response.status, headers }),
    );
    yield* sendPieces(
      send,
      FrameKind.responseBody,
      response.stream.pipe(
        Stream.flatMap((chunk) => Stream.fromIterable(splitPieces(chunk))),
        Stream.map((piece) => ["", piece] as const),
      ),
    );
    yield* send(FrameKind.responseEnd);
  });

  const forwardSocket = Effect.fn("SpacetimeTunnelHost.forwardSocket")(function* (
    send: Send,
    open: typeof SocketOpen.Type,
    inbox: Queue.Queue<Frame, Cause.Done>,
  ) {
    if (!open.path.startsWith("/")) return yield* send(FrameKind.reset, "bad_request");
    const socket = yield* Socket.makeWebSocket(`${socketOrigin}${open.path}`, {
      headers: forwardedHeaders(open.headers, options.virtualHost),
      ...(open.protocols.length > 0 ? { protocols: [...open.protocols] } : {}),
      openTimeout: "10 seconds",
    });
    // Acquiring the reader waits for the server to accept the upgrade.
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    yield* send(FrameKind.socketOpened);

    const toClient = sendPieces(
      send,
      FrameKind.socketMessage,
      Stream.fromEffectRepeat(reader.pull).pipe(
        Stream.flatMap((messages) => Stream.fromIterable(messages)),
        Stream.flatMap((message) => {
          const pieces = splitPieces(
            typeof message === "string" ? textEncoder.encode(message) : message,
          );
          const last = typeof message === "string" ? "text" : "binary";
          return Stream.fromIterable(
            pieces.map(
              (piece, index) => [index === pieces.length - 1 ? last : "more", piece] as const,
            ),
          );
        }),
      ),
    ).pipe(
      Effect.catchReason("SocketError", "SocketCloseError", (close) =>
        encodeSocketClose({
          code: close.code,
          reason: close.closeReason ?? "",
        }).pipe(Effect.flatMap((meta) => send(FrameKind.socketClose, meta))),
      ),
    );

    let pending: Array<Uint8Array> = [];
    const toServer = Stream.fromQueue(inbox).pipe(
      Stream.runForEach((frame): Effect.Effect<void, Socket.SocketError | Schema.SchemaError> => {
        if (frame.kind === FrameKind.socketClose) {
          return decodeSocketClose(frame.meta).pipe(
            Effect.flatMap(({ code, reason }) =>
              writer.write(new Socket.CloseEvent(sendableCloseCode(code), reason)),
            ),
          );
        }
        if (frame.kind !== FrameKind.socketMessage) return Effect.void;
        return decodeSocketMessageMeta(frame.meta).pipe(
          Effect.flatMap((meta) => {
            if (meta === "more") {
              pending.push(frame.data);
              return Effect.void;
            }
            const message = joinPieces([...pending, frame.data]);
            pending = [];
            return writer.write(meta === "text" ? textDecoder.decode(message) : message);
          }),
        );
      }),
    );

    yield* Effect.raceFirst(toClient, toServer);
  });

  const openStream = (frame: Frame, inbox: Queue.Queue<Frame, Cause.Done>) => {
    inboxes.set(frame.stream, inbox);
    const send = senderFor(frame.stream);
    const handle = Effect.gen(function* () {
      if (frame.kind === FrameKind.requestHead) {
        return yield* forwardRequest(send, yield* decodeRequestHead(frame.meta), inbox);
      }
      return yield* forwardSocket(send, yield* decodeSocketOpen(frame.meta), inbox);
    });
    return FiberMap.run(
      handlers,
      frame.stream,
      handle.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : send(FrameKind.reset, resetReason(cause)).pipe(Effect.ignore),
        ),
        Effect.scoped,
        Effect.ensuring(
          Effect.sync(() => {
            inboxes.delete(frame.stream);
            reorderer.forget(frame.stream);
          }),
        ),
      ),
    );
  };

  /* One call per frame on the hot path; the stream handlers carry the spans. */
  const dispatch = Effect.fnUntraced(function* (frame: Frame) {
    const inbox = inboxes.get(frame.stream);
    if (inbox === undefined) {
      if (frame.kind === FrameKind.requestHead || frame.kind === FrameKind.socketOpen) {
        yield* openStream(frame, yield* Queue.unbounded<Frame, Cause.Done>());
      }
      return;
    }
    if (frame.kind === FrameKind.reset) {
      yield* FiberMap.remove(handlers, frame.stream);
    } else if (frame.kind === FrameKind.requestEnd) {
      Queue.endUnsafe(inbox);
    } else {
      Queue.offerUnsafe(inbox, frame);
    }
  });

  yield* options.frames.pipe(
    Stream.runForEach((frame) =>
      Effect.forEach(reorderer.accept(frame), dispatch, { discard: true }),
    ),
  );
}, Effect.scoped);
