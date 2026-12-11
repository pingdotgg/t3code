// oxlint-disable effecttsgo/global-fetch -- Stands in for the platform's fetch and WebSocket.
import * as Schema from "effect/Schema";

import type { DbConnection } from "./bindings/index.ts";
import {
  type Frame,
  FrameKind,
  joinPieces,
  makeReorderer,
  ResponseHead,
  SocketClose,
  splitPieces,
  TUNNEL_HOST_SUFFIX,
  tunnelDatabase,
} from "./protocol.ts";

/** Where a tunnel database lives and the token of the client identity it lets in. */
export interface TunnelAccess {
  readonly server: string;
  readonly token: string;
}

interface StreamListener {
  readonly frame: (frame: Frame) => void;
  readonly lost: () => void;
}

interface StreamHandle {
  readonly send: (kind: number, meta?: string, data?: Uint8Array) => Promise<void>;
  readonly close: () => void;
}

const decodeResponseHead = Schema.decodeUnknownSync(ResponseHead);
const decodeSocketClose = Schema.decodeUnknownSync(SocketClose);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const EMPTY = new Uint8Array();

/** A page reload must not reuse the numbers of streams the host may still be serving. */
const randomStreamStart = () => crypto.getRandomValues(new BigUint64Array(1))[0]! >> 2n;

/** One connection to a tunnel database, shared by every request and socket through it. */
class TunnelLink {
  private readonly listeners = new Map<bigint, StreamListener>();
  private reorderer = makeReorderer();
  private nextStream = randomStreamStart();
  private connection: Promise<DbConnection> | undefined;

  private readonly database: string;
  private readonly access: TunnelAccess;

  constructor(database: string, access: TunnelAccess) {
    this.database = database;
    this.access = access;
  }

  open(listener: StreamListener): StreamHandle {
    const stream = this.nextStream++;
    this.listeners.set(stream, listener);
    const connection = this.connect();
    let seq = 0;
    return {
      send: (kind, meta = "", data = EMPTY) => {
        const frame = { stream, seq: seq++, kind, meta, data };
        return connection.then((conn) => conn.reducers.send(frame)).catch(() => this.lose(stream));
      },
      close: () => {
        this.listeners.delete(stream);
        this.reorderer.forget(stream);
      },
    };
  }

  private connect(): Promise<DbConnection> {
    if (this.connection) return this.connection;
    // The SDK is large, so only pages that use a tunnel load it.
    const attempt = import("./bindings/index.ts").then(
      ({ DbConnection }) =>
        new Promise<DbConnection>((resolve, reject) => {
          DbConnection.builder()
            .withUri(this.access.server.replace(/^http/, "ws"))
            .withDatabaseName(this.database)
            .withToken(this.access.token)
            .onConnect((conn, identity) => {
              conn.db.frame.onInsert((_ctx, frame) => this.receive(frame));
              conn
                .subscriptionBuilder()
                .onApplied(() => resolve(conn))
                .onError(() => {
                  reject(new Error("The tunnel database refused the subscription."));
                  conn.disconnect();
                })
                .subscribe(`SELECT * FROM frame WHERE sender != 0x${identity.toHexString()}`);
            })
            .onConnectError((_ctx, error) => reject(error))
            .onDisconnect(() => this.drop(attempt))
            .build();
        }),
    );
    attempt.catch(() => this.drop(attempt));
    this.connection = attempt;
    return attempt;
  }

  private receive(frame: Frame) {
    if (!this.listeners.has(frame.stream)) return;
    for (const ready of this.reorderer.accept(frame))
      this.listeners.get(ready.stream)?.frame(ready);
  }

  private lose(stream: bigint) {
    const listener = this.listeners.get(stream);
    this.listeners.delete(stream);
    this.reorderer.forget(stream);
    listener?.lost();
  }

  /** Fails everything open on a lost connection; the next request connects again. */
  private drop(attempt: Promise<DbConnection>) {
    if (this.connection !== attempt) return;
    this.connection = undefined;
    this.reorderer = makeReorderer();
    const lost = [...this.listeners.values()];
    this.listeners.clear();
    for (const listener of lost) listener.lost();
  }
}

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

const fetchThrough = async (link: TunnelLink, request: Request): Promise<Response> => {
  request.signal.throwIfAborted();
  const url = new URL(request.url);
  const body =
    request.method === "GET" || request.method === "HEAD"
      ? undefined
      : new Uint8Array(await request.arrayBuffer());
  const headers = Object.fromEntries(request.headers);
  return new Promise<Response>((resolve, reject) => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let done = false;
    const fail = (error: unknown) => {
      if (done) return;
      done = true;
      handle.close();
      if (controller) controller.error(error);
      else reject(error);
    };
    const handle = link.open({
      frame: (frame) => {
        switch (frame.kind) {
          case FrameKind.responseHead: {
            const head = decodeResponseHead(frame.meta);
            const nullBody = NULL_BODY_STATUSES.has(head.status) || request.method === "HEAD";
            const stream = nullBody
              ? null
              : new ReadableStream<Uint8Array>({
                  start: (started) => {
                    controller = started;
                  },
                  cancel: () => {
                    if (done) return;
                    done = true;
                    void handle.send(FrameKind.reset, "cancelled");
                    handle.close();
                  },
                });
            const response = new Response(stream, { status: head.status, headers: head.headers });
            Object.defineProperty(response, "url", { value: request.url });
            resolve(response);
            return;
          }
          case FrameKind.responseBody:
            controller?.enqueue(frame.data);
            return;
          case FrameKind.responseEnd:
            done = true;
            handle.close();
            controller?.close();
            return;
          case FrameKind.reset:
            fail(new TypeError(`The tunnel request failed: ${frame.meta}`));
        }
      },
      lost: () => fail(new TypeError("The tunnel connection was lost.")),
    });
    request.signal.addEventListener(
      "abort",
      () => {
        if (!done) void handle.send(FrameKind.reset, "aborted");
        fail(request.signal.reason);
      },
      { once: true },
    );
    const method = request.method;
    void handle.send(
      FrameKind.requestHead,
      JSON.stringify({ method, path: url.pathname + url.search, headers }),
    );
    for (const piece of body ? splitPieces(body) : []) {
      void handle.send(FrameKind.requestBody, "", piece);
    }
    void handle.send(FrameKind.requestEnd);
  });
};

/** A WebSocket whose traffic goes through a tunnel database instead of the network. */
class TunnelWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readonly url: string;
  readonly protocol = "";
  readonly extensions = "";
  binaryType: BinaryType = "blob";
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  private readonly handle: StreamHandle;
  private pieces: Array<Uint8Array> = [];
  // Keeps messages in the order they were sent while a Blob is still being read.
  private outgoing = Promise.resolve();

  constructor(link: TunnelLink, url: URL, protocols: ReadonlyArray<string>) {
    super();
    this.url = url.href;
    this.handle = link.open({
      frame: (frame) => this.receive(frame),
      lost: () => this.finish(1006, "", false, true),
    });
    void this.handle.send(
      FrameKind.socketOpen,
      JSON.stringify({ path: url.pathname + url.search, headers: {}, protocols }),
    );
  }

  send(data: string | ArrayBufferLike | ArrayBufferView | Blob) {
    if (this.readyState === this.CONNECTING) {
      throw new DOMException("The WebSocket is still connecting.", "InvalidStateError");
    }
    if (this.readyState !== this.OPEN) return;
    if (typeof data === "string") return this.enqueue("text", encoder.encode(data));
    if (data instanceof Blob) {
      return this.enqueue(
        "binary",
        data.arrayBuffer().then((buffer) => new Uint8Array(buffer)),
      );
    }
    const view = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    this.enqueue("binary", view.slice());
  }

  close(code?: number, reason = "") {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException(`Close code ${code} is not allowed.`, "InvalidAccessError");
    }
    if (this.readyState >= this.CLOSING) return;
    this.readyState = this.CLOSING;
    this.outgoing = this.outgoing.then(async () => {
      await this.handle.send(FrameKind.socketClose, JSON.stringify({ code: code ?? 1000, reason }));
      this.finish(code ?? 1005, reason, true);
    });
  }

  private enqueue(kind: "text" | "binary", bytes: Uint8Array | Promise<Uint8Array>) {
    const size = bytes instanceof Uint8Array ? bytes.byteLength : 0;
    this.bufferedAmount += size;
    this.outgoing = this.outgoing.then(async () => {
      const pieces = splitPieces(await bytes);
      const sent = pieces.map((piece, index) =>
        this.handle.send(
          FrameKind.socketMessage,
          index === pieces.length - 1 ? kind : "more",
          piece,
        ),
      );
      void Promise.all(sent).then(() => {
        this.bufferedAmount -= size;
      });
    });
  }

  private receive(frame: Frame) {
    switch (frame.kind) {
      case FrameKind.socketOpened:
        this.readyState = this.OPEN;
        this.emit(new Event("open"));
        return;
      case FrameKind.socketMessage: {
        this.pieces.push(frame.data);
        if (frame.meta === "more") return;
        const message = joinPieces(this.pieces);
        this.pieces = [];
        const data =
          frame.meta === "text"
            ? decoder.decode(message)
            : this.binaryType === "arraybuffer"
              ? message.slice().buffer
              : new Blob([message.slice()]);
        this.emit(new MessageEvent("message", { data }));
        return;
      }
      case FrameKind.socketClose: {
        const close = decodeSocketClose(frame.meta);
        this.finish(close.code, close.reason, true);
        return;
      }
      case FrameKind.reset:
        this.finish(1006, frame.meta, false, true);
    }
  }

  private finish(code: number, reason: string, wasClean: boolean, failed = false) {
    if (this.readyState === this.CLOSED) return;
    this.readyState = this.CLOSED;
    this.handle.close();
    if (failed) this.emit(new Event("error"));
    this.emit(new CloseEvent("close", { code, reason, wasClean }));
  }

  private emit(event: Event) {
    this.dispatchEvent(event);
    const handler = this[`on${event.type}` as "onopen"] as ((event: Event) => void) | null;
    handler?.call(this, event);
  }
}

const hrefOf = (input: RequestInfo | URL) =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

let installed = false;

/**
 * Sends requests and WebSockets for tunnel origins (`https://<database>.tunnel.invalid`) through
 * their tunnel databases, and everything else to the platform as before. Code that reads the
 * global `fetch` or `WebSocket` when it connects follows, so connections need no changes.
 */
export const installTunnelTransport = (lookup: (database: string) => TunnelAccess | undefined) => {
  if (installed) return;
  installed = true;
  const links = new Map<string, TunnelLink>();
  const linkFor = (url: URL) => {
    const database = tunnelDatabase(url.hostname);
    if (database === undefined) return undefined;
    const access = lookup(database);
    if (access === undefined) {
      throw new TypeError(`No SpacetimeDB access is saved for the tunnel ${database}.`);
    }
    const key = `${database}\n${access.server}\n${access.token}`;
    let link = links.get(key);
    if (link === undefined) {
      link = new TunnelLink(database, access);
      links.set(key, link);
    }
    return link;
  };

  const platformFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (!hrefOf(input).includes(TUNNEL_HOST_SUFFIX)) return platformFetch(input, init);
    try {
      const request = new Request(input, init);
      const link = linkFor(new URL(request.url));
      return link ? fetchThrough(link, request) : platformFetch(request);
    } catch (error) {
      return Promise.reject(error);
    }
  };

  globalThis.WebSocket = new Proxy(globalThis.WebSocket, {
    construct(PlatformWebSocket, args: [string | URL, (string | Array<string>)?]) {
      const url = new URL(args[0], globalThis.location?.href);
      const link = linkFor(url);
      if (link === undefined) return new PlatformWebSocket(...args);
      const protocols = args[1] === undefined ? [] : [args[1]].flat();
      return new TunnelWebSocket(link, url, protocols);
    },
  });
};
