import * as Socket from "effect/socket/Socket";

type EventType = "open" | "message" | "error" | "close";

interface Subscription {
  remove(): void;
}

/** The part of `nitro-networking`'s WebSocket this adapter drives. */
export interface NativeSocket {
  send(data: string | ArrayBuffer): Promise<void>;
  close(): void;
  addOnOpenedListener(listener: () => void): Subscription;
  addOnMessageReceivedListener(listener: (data: string | ArrayBuffer) => void): Subscription;
  addOnClosedListener(listener: () => void): Subscription;
  addOnErrorListener(listener: (error: Error) => void): Subscription;
}

interface Listener {
  readonly listener: (event: Socket.WebSocketEvent) => void;
  readonly once: boolean;
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
const DEFAULT_SEND_TIMEOUT_MS = 15_000;
const OUTBOX_COMPACT_THRESHOLD = 1024;

export interface ConnectionOptions {
  /** Max time a single native `send()` may stay pending before the socket is treated as dead. */
  readonly sendTimeoutMs?: number;
}

/** WHATWG-shaped socket over Nitro's listener-based WebSocket, for Effect's `Socket`. */
export class Connection implements Socket.WebSocketLike {
  readyState: number = CONNECTING;

  readonly #native: NativeSocket;
  readonly #sendTimeoutMs: number;
  readonly #listeners = new Map<EventType, Array<Listener>>();
  readonly #subscriptions: ReadonlyArray<Subscription>;
  // Nitro only keeps order between sends that were awaited, and Effect writes synchronously.
  #outbox: Array<string | ArrayBuffer | undefined> = [];
  #outboxHead = 0;
  // Native receive loops can deliver a frame before `didOpen` runs on JS; hold until OPEN.
  readonly #pendingMessages: Array<string | ArrayBuffer> = [];
  #draining = false;
  #localCloseCode: number | undefined;
  #failed = false;
  #deferClose = false;
  #deferredClosePending = false;

  constructor(native: NativeSocket, options?: ConnectionOptions) {
    this.#native = native;
    this.#sendTimeoutMs = options?.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.#subscriptions = [
      native.addOnOpenedListener(() => this.#handleOpen()),
      native.addOnMessageReceivedListener((data) => this.#handleMessage(data)),
      native.addOnErrorListener((error) => this.#handleError(error)),
      native.addOnClosedListener(() => this.#handleClose()),
    ];
  }

  addEventListener(
    type: EventType,
    listener: (event: Socket.WebSocketEvent) => void,
    options?: { readonly once?: boolean },
  ): void {
    const entries = this.#listeners.get(type) ?? [];
    if (entries.some((entry) => entry.listener === listener)) return;
    entries.push({ listener, once: options?.once === true });
    this.#listeners.set(type, entries);
  }

  removeEventListener(type: EventType, listener: (event: Socket.WebSocketEvent) => void): void {
    const entries = this.#listeners.get(type);
    if (entries === undefined) return;
    this.#listeners.set(
      type,
      entries.filter((entry) => entry.listener !== listener),
    );
  }

  send(data: string | Uint8Array<ArrayBuffer>): void {
    if (this.readyState === CONNECTING) {
      throw new Error("InvalidStateError: WebSocket is still connecting");
    }
    // Browsers drop writes after close instead of throwing.
    if (this.readyState !== OPEN) return;
    this.#outbox.push(
      typeof data === "string"
        ? data
        : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    );
    if (!this.#draining) void this.#drain();
  }

  close(code = 1000, _reason = ""): void {
    if (this.readyState >= CLOSING) return;
    this.readyState = CLOSING;
    this.#localCloseCode = code;
    this.#outbox.length = 0;
    this.#outboxHead = 0;
    this.#pendingMessages.length = 0;
    try {
      this.#native.close();
    } catch {
      this.#handleClose();
    }
  }

  #sendWithTimeout(payload: string | ArrayBuffer): Promise<void> {
    if (this.#sendTimeoutMs <= 0 || !Number.isFinite(this.#sendTimeoutMs)) {
      return this.#native.send(payload);
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`WebSocket send timed out after ${this.#sendTimeoutMs}ms`));
      }, this.#sendTimeoutMs);
      this.#native.send(payload).then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        (cause: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(cause instanceof Error ? cause : new Error(String(cause)));
        },
      );
    });
  }

  async #drain(): Promise<void> {
    this.#draining = true;
    try {
      while (this.#outboxHead < this.#outbox.length && this.readyState === OPEN) {
        const head = this.#outboxHead;
        const next = this.#outbox[head]!;
        const nextHead = head + 1;
        if (nextHead >= this.#outbox.length) {
          this.#outbox.length = 0;
          this.#outboxHead = 0;
        } else if (nextHead >= OUTBOX_COMPACT_THRESHOLD && nextHead * 2 >= this.#outbox.length) {
          this.#outbox = this.#outbox.slice(nextHead);
          this.#outboxHead = 0;
        } else {
          this.#outbox[head] = undefined;
          this.#outboxHead = nextHead;
        }
        try {
          await this.#sendWithTimeout(next);
        } catch (cause) {
          if (this.readyState >= CLOSING) return;
          const error = cause instanceof Error ? cause : new Error(String(cause));
          // Tear down the native socket before dispatching error, while holding any synchronous
          // close callback until after error so listeners always observe error-then-close.
          this.#deferClose = true;
          this.close(1006);
          this.#deferClose = false;
          this.#handleError(error);
          if (this.#deferredClosePending) {
            this.#deferredClosePending = false;
            this.#handleClose();
          }
          return;
        }
      }
    } finally {
      this.#draining = false;
    }
  }

  #handleOpen(): void {
    if (this.readyState !== CONNECTING) return;
    this.readyState = OPEN;
    this.#dispatch("open", { type: "open" });
    if (this.#pendingMessages.length > 0 && this.readyState === OPEN) {
      const queued = this.#pendingMessages.splice(0);
      for (const data of queued) {
        if (this.readyState !== OPEN) break;
        this.#dispatch("message", { type: "message", data });
      }
    }
  }

  #handleMessage(data: string | ArrayBuffer): void {
    if (this.readyState === CONNECTING) {
      this.#pendingMessages.push(data);
      return;
    }
    if (this.readyState !== OPEN) return;
    this.#dispatch("message", { type: "message", data });
  }

  #handleError(error: Error): void {
    if (this.readyState === CLOSED || this.#failed) return;
    this.#failed = true;
    this.#dispatch("error", { type: "error", message: error.message });
  }

  #handleClose(): void {
    if (this.readyState === CLOSED) return;
    if (this.#deferClose) {
      this.#deferredClosePending = true;
      return;
    }
    this.readyState = CLOSED;
    this.#outbox.length = 0;
    this.#outboxHead = 0;
    for (const subscription of this.#subscriptions) subscription.remove();
    // Nitro reports no close code: 1005 is the spec's "no status received".
    const code = this.#localCloseCode ?? (this.#failed ? 1006 : 1005);
    this.#dispatch("close", { type: "close", code, reason: "", wasClean: !this.#failed });
  }

  #dispatch(type: EventType, event: Socket.WebSocketEvent & Record<string, unknown>): void {
    const entries = this.#listeners.get(type);
    if (entries === undefined || entries.length === 0) return;
    if (entries.some((entry) => entry.once)) {
      this.#listeners.set(
        type,
        entries.filter((entry) => !entry.once),
      );
    }
    const listenerCount = entries.length;
    for (let index = 0; index < listenerCount; index++) {
      entries[index]!.listener(event);
    }
  }
}

/**
 * On iOS nitro-networking opens every socket on one shared URLSession and receives before the
 * upgrade, so reconnects after a network change kept failing. Only Android keeps it, for sockets
 * that need no handshake headers.
 */
export const usesNitroNetworking = (
  os: "ios" | "android",
  headers: Readonly<Record<string, string>>,
): boolean => os === "android" && Object.keys(headers).length === 0;

export const makeConstructor =
  (
    open: (url: string, headers?: Readonly<Record<string, string>>) => NativeSocket,
    connectionOptions?: ConnectionOptions,
  ): Socket.WebSocketConstructor["Service"] =>
  (url, options) => {
    if (options === undefined || (Array.isArray(options) && options.length === 0)) {
      return new Connection(open(url), connectionOptions);
    }
    if (
      typeof options === "object" &&
      !Array.isArray(options) &&
      (options.protocols === undefined ||
        (Array.isArray(options.protocols) && options.protocols.length === 0))
    ) {
      return new Connection(open(url, options.headers), connectionOptions);
    }
    throw new TypeError("WebSocket subprotocols are not supported by Nitro UI");
  };
