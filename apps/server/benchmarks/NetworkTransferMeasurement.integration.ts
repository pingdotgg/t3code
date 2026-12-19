// oxlint-disable effecttsgo/node-builtin-import -- Measures the real Node HTTP and WebSocket transports.
import * as NodeHttp from "node:http";
import * as NodeZlib from "node:zlib";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { WsRpcGroup } from "@t3tools/contracts";
import {
  DEFAULT_SOCKET_ACK_WINDOW,
  joinSocketFrameParts,
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_BYTE_WINDOWED_STREAMS,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
} from "@t3tools/shared/socketFrameParts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

export class TransferHttpRequestError extends Schema.TaggedError<TransferHttpRequestError>()(
  "TransferHttpRequestError",
  {
    url: Schema.String,
    cause: Schema.Defect(),
  },
) {}

class TransferWebSocketOpenError extends Schema.TaggedError<TransferWebSocketOpenError>()(
  "TransferWebSocketOpenError",
  {
    cause: Schema.Defect(),
  },
) {}

export interface HttpTransferMeasurement {
  readonly status: number;
  readonly contentEncoding: string | null;
  readonly etag: string | null;
  readonly encodedBody: Uint8Array;
  readonly encodedBodyBytes: number;
  readonly decodedBody: Uint8Array;
  readonly decodedBodyBytes: number;
  readonly wireBytes: number;
  readonly rxWireBytes: number;
  readonly txWireBytes: number;
  readonly totalWireBytes: number;
  readonly txBodyBytes: number;
}

function decompressHttpBody(encodedBody: Buffer, contentEncoding: string | null): Uint8Array {
  if (encodedBody.byteLength === 0) return encodedBody;
  switch (contentEncoding?.trim().toLowerCase()) {
    case "gzip":
      return NodeZlib.gunzipSync(encodedBody);
    case "br":
      return NodeZlib.brotliDecompressSync(encodedBody);
    case "zstd":
      return NodeZlib.zstdDecompressSync(encodedBody);
    case "deflate":
      return NodeZlib.inflateSync(encodedBody);
    default:
      return encodedBody;
  }
}

const measureHttpRequest = Effect.fn("TransferBudget.measureHttpRequest")(function* (input: {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly acceptEncoding?: string;
  readonly body?: string | Uint8Array;
  readonly contentType?: string;
}) {
  const requestBody =
    input.body === undefined
      ? undefined
      : typeof input.body === "string"
        ? Buffer.from(input.body, "utf8")
        : Buffer.from(input.body.buffer, input.body.byteOffset, input.body.byteLength);
  const txBodyBytes = requestBody?.byteLength ?? 0;

  return yield* Effect.tryPromise({
    try: () =>
      new Promise<HttpTransferMeasurement>((resolve, reject) => {
        let socketBytesBeforeResponse = 0;
        let socketBytesBeforeRequest = 0;
        const requestHeaders: Record<string, string> = {
          "accept-encoding": input.acceptEncoding ?? "gzip",
          connection: "close",
        };
        if (requestBody !== undefined) {
          requestHeaders["content-length"] = String(requestBody.byteLength);
          requestHeaders["content-type"] = input.contentType ?? "application/json";
        }
        if (input.headers !== undefined) {
          for (const [key, value] of Object.entries(input.headers)) {
            requestHeaders[key.toLowerCase()] = value;
          }
        }
        const request = NodeHttp.request(
          input.url,
          {
            method: input.method,
            agent: false,
            headers: requestHeaders,
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.once("error", reject);
            response.once("end", () => {
              try {
                const encodedBody = Buffer.concat(chunks);
                const encodingHeader = response.headers["content-encoding"];
                const contentEncoding = Array.isArray(encodingHeader)
                  ? (encodingHeader[0] ?? null)
                  : (encodingHeader ?? null);
                const etagHeader = response.headers.etag;
                const etag = Array.isArray(etagHeader)
                  ? (etagHeader[0] ?? null)
                  : (etagHeader ?? null);
                const decodedBody = decompressHttpBody(encodedBody, contentEncoding);
                const rxWireBytes = Math.max(
                  0,
                  response.socket.bytesRead - socketBytesBeforeResponse,
                );
                const txWireBytes = Math.max(
                  0,
                  response.socket.bytesWritten - socketBytesBeforeRequest,
                );
                resolve({
                  status: response.statusCode ?? 0,
                  contentEncoding,
                  etag,
                  encodedBody,
                  encodedBodyBytes: encodedBody.byteLength,
                  decodedBody,
                  decodedBodyBytes: decodedBody.byteLength,
                  wireBytes: rxWireBytes,
                  rxWireBytes,
                  txWireBytes,
                  totalWireBytes: rxWireBytes + txWireBytes,
                  txBodyBytes,
                });
              } catch (cause) {
                reject(cause);
              }
            });
          },
        );
        request.once("socket", (socket) => {
          socketBytesBeforeResponse = socket.bytesRead;
          socketBytesBeforeRequest = socket.bytesWritten;
        });
        request.once("error", reject);
        request.setTimeout(10_000, () => {
          request.destroy(new Error(`Timed out reading ${input.url}`));
        });
        if (requestBody !== undefined) {
          request.write(requestBody);
        }
        request.end();
      }),
    catch: (cause) => new TransferHttpRequestError({ url: input.url, cause }),
  });
});

export const measureHttpGet = Effect.fn("TransferBudget.measureHttpGet")(function* (input: {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly acceptEncoding?: string;
}) {
  return yield* measureHttpRequest({
    method: "GET",
    url: input.url,
    ...(input.headers !== undefined ? { headers: input.headers } : {}),
    ...(input.acceptEncoding !== undefined ? { acceptEncoding: input.acceptEncoding } : {}),
  });
});

export const measureHttpPost = Effect.fn("TransferBudget.measureHttpPost")(function* (input: {
  readonly url: string;
  readonly body: string | Uint8Array;
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly acceptEncoding?: string;
}) {
  return yield* measureHttpRequest({
    method: "POST",
    url: input.url,
    body: input.body,
    ...(input.contentType !== undefined ? { contentType: input.contentType } : {}),
    ...(input.headers !== undefined ? { headers: input.headers } : {}),
    ...(input.acceptEncoding !== undefined ? { acceptEncoding: input.acceptEncoding } : {}),
  });
});

export interface WebSocketTransferTotals {
  readonly wireBytes: number;
  readonly decodedBytes: number;
  readonly messages: number;
}

export interface BidirectionalWebSocketTransferTotals extends WebSocketTransferTotals {
  readonly rxWireBytes: number;
  readonly txWireBytes: number;
  readonly totalWireBytes: number;
  readonly rxDecodedBytes: number;
  readonly txDecodedBytes: number;
  readonly rxMessages: number;
  readonly txMessages: number;
  readonly upgradeRxBytes: number;
  readonly upgradeTxBytes: number;
}

function assertNonNegativeDelta(label: string, after: number, before: number): number {
  const delta = after - before;
  if (delta < 0) {
    throw new Error(`WebSocket transfer counter ${label} moved backwards (${before} -> ${after})`);
  }
  return delta;
}

export function diffWebSocketTransferTotals(
  after: BidirectionalWebSocketTransferTotals,
  before: BidirectionalWebSocketTransferTotals,
): BidirectionalWebSocketTransferTotals {
  const rxWireBytes = assertNonNegativeDelta("rxWireBytes", after.rxWireBytes, before.rxWireBytes);
  const txWireBytes = assertNonNegativeDelta("txWireBytes", after.txWireBytes, before.txWireBytes);
  const rxDecodedBytes = assertNonNegativeDelta(
    "rxDecodedBytes",
    after.rxDecodedBytes,
    before.rxDecodedBytes,
  );
  const txDecodedBytes = assertNonNegativeDelta(
    "txDecodedBytes",
    after.txDecodedBytes,
    before.txDecodedBytes,
  );
  const rxMessages = assertNonNegativeDelta("rxMessages", after.rxMessages, before.rxMessages);
  const txMessages = assertNonNegativeDelta("txMessages", after.txMessages, before.txMessages);
  return {
    wireBytes: rxWireBytes,
    decodedBytes: rxDecodedBytes,
    messages: rxMessages,
    rxWireBytes,
    txWireBytes,
    totalWireBytes: rxWireBytes + txWireBytes,
    rxDecodedBytes,
    txDecodedBytes,
    rxMessages,
    txMessages,
    upgradeRxBytes: 0,
    upgradeTxBytes: 0,
  };
}

export interface WebSocketTransferRecorder {
  readonly connect: (
    url: string,
    protocols: string | string[] | undefined,
    cookie: string,
  ) => globalThis.WebSocket;
  readonly totals: () => BidirectionalWebSocketTransferTotals;
  readonly negotiatedExtensions: () => string;
  /** Resolves after upgrade; later totals exclude the upgrade exchange. */
  readonly awaitOpen: Effect.Effect<void>;
  /** Resolves once every queued ws.send frame has flushed to the underlying TCP socket. */
  readonly awaitFlushed: Effect.Effect<void>;
}

interface NodeWebSocketWithTransport extends NodeWS.WebSocket {
  readonly _socket?: {
    readonly bytesRead: number;
    readonly bytesWritten: number;
  };
  setSocket?: (
    socket: {
      readonly bytesRead: number;
      readonly bytesWritten: number;
    },
    head: Buffer,
    options: unknown,
  ) => void;
}

function rawDataBytes(data: NodeWS.RawData): number {
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.byteLength, 0);
  }
  return data.byteLength;
}

function outboundPayloadBytes(data: string | ArrayBuffer | ArrayBufferView): number {
  if (typeof data === "string") {
    return Buffer.byteLength(data, "utf8");
  }
  return data.byteLength;
}

function makeWebSocketTransferRecorder(options?: {
  readonly perMessageDeflate?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
}): WebSocketTransferRecorder {
  const perMessageDeflate = options?.perMessageDeflate ?? true;
  let socket: NodeWebSocketWithTransport | null = null;
  // Keep wire totals after WebSocket close for reconnect measurements.
  let transport: NodeWebSocketWithTransport["_socket"] | null = null;
  let bytesReadAtOpen = 0;
  let bytesWrittenAtOpen = 0;
  let rxDecodedBytes = 0;
  let txDecodedBytes = 0;
  let rxMessages = 0;
  let txMessages = 0;
  let pendingSends = 0;
  let flushError: Error | null = null;
  const flushWaiters = new Set<(error?: Error) => void>();
  const notifyFlushWaiters = () => {
    if (flushError !== null) {
      const error = flushError;
      for (const waiter of flushWaiters) waiter(error);
      flushWaiters.clear();
      return;
    }
    if (pendingSends > 0) return;
    for (const waiter of flushWaiters) waiter();
    flushWaiters.clear();
  };
  const recordFlushError = (error: Error) => {
    if (flushError === null) flushError = error;
    notifyFlushWaiters();
  };
  let resolveOpen: () => void = () => {};
  let rejectOpen: (error: Error) => void = () => {};
  const opened = new Promise<void>((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });
  // awaitOpen may never run if layer construction fails first; prevent an unhandled rejection.
  opened.catch(() => {});

  return {
    connect: (url, protocols, cookie) => {
      const headers: Record<string, string> = {
        ...options?.headers,
        ...(cookie !== "" ? { cookie } : {}),
      };
      const nextSocket = new NodeWS.WebSocket(url, protocols, {
        headers,
        perMessageDeflate,
      }) as NodeWebSocketWithTransport;
      socket = nextSocket;
      const rawSend: (
        this: NodeWS.WebSocket,
        data: string | ArrayBuffer | ArrayBufferView,
        options: {
          readonly mask?: boolean;
          readonly binary?: boolean;
          readonly compress?: boolean;
          readonly fin?: boolean;
        },
        cb?: (err?: Error) => void,
      ) => void = nextSocket.send;
      Object.defineProperty(nextSocket, "send", {
        configurable: true,
        writable: true,
        value: (
          data: string | ArrayBuffer | ArrayBufferView,
          optionsOrCallback?:
            | {
                readonly mask?: boolean;
                readonly binary?: boolean;
                readonly compress?: boolean;
                readonly fin?: boolean;
              }
            | ((err?: Error) => void),
          callback?: (err?: Error) => void,
        ) => {
          if (nextSocket.readyState === nextSocket.OPEN) {
            txDecodedBytes += outboundPayloadBytes(data);
            txMessages += 1;
          }
          let settled = false;
          const onDone = (err?: Error) => {
            if (settled) return;
            settled = true;
            pendingSends = Math.max(0, pendingSends - 1);
            if (err) {
              recordFlushError(err);
              return;
            }
            notifyFlushWaiters();
          };
          pendingSends += 1;
          try {
            if (typeof optionsOrCallback === "function") {
              rawSend.call(nextSocket, data, {}, (err) => {
                onDone(err);
                optionsOrCallback(err);
              });
            } else if (optionsOrCallback !== undefined) {
              rawSend.call(nextSocket, data, optionsOrCallback, (err) => {
                onDone(err);
                callback?.(err);
              });
            } else {
              rawSend.call(nextSocket, data, {}, (err) => {
                onDone(err);
                callback?.(err);
              });
            }
          } catch (error) {
            onDone(error instanceof Error ? error : new Error(String(error)));
            throw error;
          }
        },
      });
      let isOpen = false;
      let capturedUpgradeBoundary = false;
      const rawSetSocket = nextSocket.setSocket;
      if (typeof rawSetSocket === "function") {
        nextSocket.setSocket = (rawSocket, head, setSocketOptions) => {
          transport = rawSocket;
          // Exclude any WebSocket frame bytes that arrived in the same TCP read as the HTTP 101 upgrade.
          bytesReadAtOpen = Math.max(0, rawSocket.bytesRead - head.length);
          bytesWrittenAtOpen = rawSocket.bytesWritten;
          capturedUpgradeBoundary = true;
          rawSetSocket.call(nextSocket, rawSocket, head, setSocketOptions);
        };
      }
      nextSocket.once("open", () => {
        isOpen = true;
        if (!capturedUpgradeBoundary) {
          transport = nextSocket._socket ?? null;
          bytesReadAtOpen = transport?.bytesRead ?? 0;
          bytesWrittenAtOpen = transport?.bytesWritten ?? 0;
        }
        resolveOpen();
      });
      // Leave unexpected-response unhandled so ws runs abortHandshake, destroys the socket, and emits error/close.
      nextSocket.once("error", (error) => {
        if (!isOpen) {
          rejectOpen(error instanceof Error ? error : new Error(String(error)));
        }
      });
      nextSocket.once("close", (code, reason) => {
        const detail = reason.length > 0 ? ` (${reason.toString("utf8")})` : "";
        if (!isOpen) {
          rejectOpen(new Error(`WebSocket closed before opening with code ${code}${detail}`));
        }
        if (pendingSends > 0) {
          pendingSends = 0;
          recordFlushError(
            new Error(`WebSocket closed with code ${code}${detail} while sends were pending`),
          );
          return;
        }
        notifyFlushWaiters();
      });
      nextSocket.on("message", (data) => {
        const bytes = rawDataBytes(data);
        rxDecodedBytes += bytes;
        rxMessages += 1;
      });
      return nextSocket as unknown as globalThis.WebSocket;
    },
    totals: () => {
      const activeTransport = transport ?? socket?._socket ?? null;
      const rxWireBytes = Math.max(0, (activeTransport?.bytesRead ?? 0) - bytesReadAtOpen);
      const txWireBytes = Math.max(0, (activeTransport?.bytesWritten ?? 0) - bytesWrittenAtOpen);
      return {
        wireBytes: rxWireBytes,
        decodedBytes: rxDecodedBytes,
        messages: rxMessages,
        rxWireBytes,
        txWireBytes,
        totalWireBytes: rxWireBytes + txWireBytes,
        rxDecodedBytes,
        txDecodedBytes,
        rxMessages,
        txMessages,
        upgradeRxBytes: bytesReadAtOpen,
        upgradeTxBytes: bytesWrittenAtOpen,
      };
    },
    negotiatedExtensions: () => socket?.extensions ?? "",
    awaitOpen: Effect.tryPromise({
      try: () => opened,
      catch: (cause) => new TransferWebSocketOpenError({ cause }),
    }).pipe(
      Effect.orDie,
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.die(new Error("Timed out waiting for the WebSocket to open")),
      }),
    ),
    awaitFlushed: Effect.callback<void>((resume) => {
      if (flushError !== null) {
        resume(Effect.die(flushError));
        return;
      }
      if (pendingSends === 0) {
        resume(Effect.void);
        return;
      }
      const onFlush = (error?: Error) => {
        resume(error ? Effect.die(error) : Effect.void);
      };
      flushWaiters.add(onFlush);
      return Effect.sync(() => {
        flushWaiters.delete(onFlush);
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.die(new Error("Timed out waiting for WebSocket sends to flush")),
      }),
    ),
  };
}

function withFramePartsQueryParam(url: string): string {
  const parsed = new URL(url);
  if (!parsed.searchParams.has(SOCKET_FRAME_PARTS_QUERY_PARAM)) {
    parsed.searchParams.set(SOCKET_FRAME_PARTS_QUERY_PARAM, "1");
  }
  if (!parsed.searchParams.has(SOCKET_ACK_WINDOW_QUERY_PARAM)) {
    parsed.searchParams.set(SOCKET_ACK_WINDOW_QUERY_PARAM, String(DEFAULT_SOCKET_ACK_WINDOW));
  }
  return parsed.toString();
}

function layerCountingWsRpcProtocol(input: {
  readonly url: string;
  readonly cookie: string;
  readonly recorder: WebSocketTransferRecorder;
  readonly frameParts?: boolean;
}) {
  const socketUrl = input.frameParts === true ? withFramePartsQueryParam(input.url) : input.url;
  const effectiveAckWindow = input.frameParts === true ? DEFAULT_SOCKET_ACK_WINDOW : 1;
  const byteWindowedRequests = new Set<string>();
  const ackedChunksByRequest = new Map<string, number>();
  const layerWebSocketConstructor = Layer.succeed(Socket.WebSocketConstructor, (url, protocols) =>
    input.recorder.connect(url, protocols as string | string[] | undefined, input.cookie),
  );
  const baseSocketLayer = Socket.layerWebSocket(socketUrl, { openTimeout: "10 seconds" }).pipe(
    Layer.provide(layerWebSocketConstructor),
  );
  const socketLayer =
    input.frameParts === true
      ? Layer.effect(
          Socket.Socket,
          Effect.map(Effect.service(Socket.Socket), joinSocketFrameParts),
        ).pipe(Layer.provide(baseSocketLayer))
      : baseSocketLayer;
  return Layer.effect(
    RpcClient.Protocol,
    RpcClient.makeProtocolSocket().pipe(
      Effect.map((protocol) => ({
        ...protocol,
        run: (clientId, handle) =>
          protocol.run(clientId, (message) =>
            Effect.suspend(() => {
              if (message._tag === "Chunk") {
                const id = String(message.requestId);
                if (!byteWindowedRequests.has(id) && !ackedChunksByRequest.has(id)) {
                  ackedChunksByRequest.set(id, 0);
                }
              } else if (message._tag === "Exit") {
                const id = String(message.requestId);
                byteWindowedRequests.delete(id);
                ackedChunksByRequest.delete(id);
              } else if (message._tag === "Defect" || message._tag === "ClientProtocolError") {
                byteWindowedRequests.clear();
                ackedChunksByRequest.clear();
              }
              return handle(message);
            }),
          ),
        send: (clientId, request, transferables) =>
          Effect.suspend(() => {
            if (request._tag === "Request") {
              if (SOCKET_BYTE_WINDOWED_STREAMS.has(request.tag)) {
                byteWindowedRequests.add(String(request.id));
              }
            } else if (request._tag === "Interrupt") {
              const id = String(request.requestId);
              byteWindowedRequests.delete(id);
              ackedChunksByRequest.delete(id);
            } else if (request._tag === "Ack") {
              const id = String(request.requestId);
              if (!byteWindowedRequests.has(id) && effectiveAckWindow > 1) {
                const acked = ackedChunksByRequest.get(id);
                if (acked === undefined) return Effect.void;
                const next = acked + 1;
                if (next < effectiveAckWindow) {
                  ackedChunksByRequest.set(id, next);
                  return Effect.void;
                }
                ackedChunksByRequest.set(id, 0);
              }
            }
            return protocol.send(clientId, request, transferables);
          }),
      })),
    ),
  ).pipe(Layer.provide(socketLayer), Layer.provide(RpcSerialization.layerJson));
}

const makeCountingWsRpcClient = RpcClient.make(WsRpcGroup);
export type CountingWsRpcClient = Effect.Success<typeof makeCountingWsRpcClient>;

export interface MeasuredWsClient {
  readonly client: CountingWsRpcClient;
  readonly recorder: WebSocketTransferRecorder;
  readonly scope: Scope.Scope;
  readonly close: Effect.Effect<void>;
}

export const openMeasuredWsClient = Effect.fn("TransferBudget.openMeasuredWsClient")(
  function* (input: {
    readonly url: string;
    readonly cookie: string;
    readonly perMessageDeflate?: boolean;
    readonly frameParts?: boolean;
    readonly headers?: Readonly<Record<string, string>>;
  }) {
    const recorder = makeWebSocketTransferRecorder({
      ...(input.perMessageDeflate !== undefined
        ? { perMessageDeflate: input.perMessageDeflate }
        : {}),
      ...(input.headers !== undefined ? { headers: input.headers } : {}),
    });
    const parent = yield* Effect.scope;
    const scope = yield* Scope.fork(parent);
    const protocol = yield* Layer.buildWithScope(
      layerCountingWsRpcProtocol({
        url: input.url,
        cookie: input.cookie,
        recorder,
        ...(input.frameParts !== undefined ? { frameParts: input.frameParts } : {}),
      }),
      scope,
    );
    const client = yield* makeCountingWsRpcClient.pipe(
      Effect.provide(protocol),
      Scope.provide(scope),
    );
    yield* recorder.awaitOpen;
    return {
      client,
      recorder,
      scope,
      close: Scope.close(scope, Exit.void),
    } satisfies MeasuredWsClient;
  },
);
