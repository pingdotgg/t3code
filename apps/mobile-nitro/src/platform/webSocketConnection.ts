import * as Socket from "effect/socket/Socket";

type EventType = "open" | "message" | "error" | "close";

interface Subscription {
  remove(): void;
}

/** A socket native opened before JavaScript loaded, as it stood when this adapter took it. */
export interface EarlySocket {
  readonly opened: boolean;
  /** The requests native already sent on it. The session adopts their replies. */
  readonly sentBootstrapFrames: ReadonlyArray<string>;
}

/** The part of `nitro-networking`'s WebSocket this adapter drives. */
export interface NativeSocket {
  send(data: string | ArrayBuffer): Promise<void>;
  close(): void;
  addOnOpenedListener(listener: () => void): Subscription;
  addOnMessageReceivedListener(listener: (data: string | ArrayBuffer) => void): Subscription;
  addOnClosedListener(listener: () => void): Subscription;
  addOnErrorListener(listener: (error: Error) => void): Subscription;
  readonly early?: EarlySocket | undefined;
  /** The HTTP status of an upgrade the host refused. */
  readonly upgradeStatus?: (() => number | undefined) | undefined;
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
// Twice what native holds for an early socket, so its backlog and a few live frames fit.
const MAX_HELD_MESSAGES = 1024;
const MAX_HELD_BYTES = 8 * 1024 * 1024;

export interface ConnectionOptions {
  /** Max time a single native `send()` may stay pending before the socket is treated as dead. */
  readonly sendTimeoutMs?: number;
  readonly onOpened?: () => void;
  readonly onFirstMessage?: () => void;
}

/**
 * WHATWG-shaped socket over Nitro's listener-based WebSocket, for Effect's `Socket`.
 *
 * Native delivers events on later turns, and an early socket may already hold replies or have
 * failed. So a message, error or close waits until a listener for it has been attached, and they
 * reach the listeners in that order.
 */
export class Connection implements Socket.WebSocketLike {
  readyState: number = CONNECTING;
  readonly earlyClaimed: boolean;
  readonly sentBootstrapFramePayloads: ReadonlyArray<string> | undefined;
  upgradeStatus: number | undefined;

  readonly #native: NativeSocket;
  readonly #sendTimeoutMs: number;
  readonly #options: ConnectionOptions | undefined;
  readonly #listeners = new Map<EventType, Array<Listener>>();
  readonly #attached = new Set<EventType>();
  readonly #subscriptions: ReadonlyArray<Subscription>;
  // Nitro only keeps order between sends that were awaited, and Effect writes synchronously.
  readonly #outbox: Array<string | ArrayBuffer> = [];
  #heldMessages: Array<string | ArrayBuffer> = [];
  #heldBytes = 0;
  #heldError: Error | undefined;
  #heldClose = false;
  #flushQueued = false;
  #receivedMessage = false;
  #draining = false;
  #localCloseCode: number | undefined;
  #failed = false;

  constructor(native: NativeSocket, options?: ConnectionOptions) {
    this.#native = native;
    this.#options = options;
    this.#sendTimeoutMs = options?.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    const early = native.early;
    this.earlyClaimed = early !== undefined;
    this.sentBootstrapFramePayloads = early?.sentBootstrapFrames;
    if (early?.opened === true) {
      this.readyState = OPEN;
      options?.onOpened?.();
    }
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
    if (this.#attached.has(type)) return;
    this.#attached.add(type);
    // On a later microtask, so every listener added in this turn sees what was held.
    if (
      !this.#flushQueued &&
      (this.#heldMessages.length > 0 || this.#heldError !== undefined || this.#heldClose)
    ) {
      this.#flushQueued = true;
      queueMicrotask(() => {
        this.#flushQueued = false;
        this.#flush();
      });
    }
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
    if (this.#localCloseCode !== undefined || this.readyState === CLOSED) return;
    this.readyState = CLOSING;
    this.#localCloseCode = code;
    this.#outbox.length = 0;
    this.#heldMessages = [];
    this.#heldBytes = 0;
    if (this.#heldClose) {
      this.#flush();
      return;
    }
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
      while (this.#outbox.length > 0 && this.readyState === OPEN) {
        const next = this.#outbox.shift()!;
        try {
          await this.#sendWithTimeout(next);
        } catch (cause) {
          if (this.readyState >= CLOSING) return;
          // Held first, so the close this causes reaches listeners after the error.
          this.#fail(cause instanceof Error ? cause : new Error(String(cause)));
          this.close(1006);
          this.#flush();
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
    this.#options?.onOpened?.();
    this.#dispatch("open", { type: "open" });
    this.#flush();
  }

  #handleMessage(data: string | ArrayBuffer): void {
    if (this.readyState === CLOSED || this.#localCloseCode !== undefined || this.#heldClose) return;
    if (!this.#receivedMessage) {
      this.#receivedMessage = true;
      this.#options?.onFirstMessage?.();
    }
    if (
      this.readyState === OPEN &&
      this.#attached.has("message") &&
      this.#heldMessages.length === 0
    ) {
      this.#dispatch("message", { type: "message", data });
      return;
    }
    const bytes = typeof data === "string" ? data.length : data.byteLength;
    if (
      this.#heldMessages.length >= MAX_HELD_MESSAGES ||
      this.#heldBytes + bytes > MAX_HELD_BYTES
    ) {
      this.#heldMessages = [];
      this.#heldBytes = 0;
      this.#fail(new Error("WebSocket receive buffer is full."));
      this.close(1008);
      this.#flush();
      return;
    }
    this.#heldMessages.push(data);
    this.#heldBytes += bytes;
  }

  #fail(error: Error): void {
    if (this.#failed) return;
    this.#failed = true;
    this.#heldError = error;
  }

  #handleError(error: Error): void {
    if (this.readyState === CLOSED || this.#failed) return;
    if (this.readyState === CONNECTING) this.upgradeStatus = this.#native.upgradeStatus?.();
    this.#fail(error);
    this.#flush();
  }

  #handleClose(): void {
    if (this.readyState === CLOSED || this.#heldClose) return;
    this.#heldClose = true;
    // Not writable from here on, also while the messages held before the close are delivered.
    if (this.readyState === OPEN) this.readyState = CLOSING;
    this.#outbox.length = 0;
    this.#flush();
  }

  /** Delivers what is held to the listeners attached for it: messages, then error, then close. */
  #flush(): void {
    if (
      this.#heldMessages.length > 0 &&
      this.readyState !== CONNECTING &&
      this.#attached.has("message")
    ) {
      const held = this.#heldMessages;
      this.#heldMessages = [];
      this.#heldBytes = 0;
      for (const data of held) {
        if (this.#localCloseCode !== undefined) break;
        this.#dispatch("message", { type: "message", data });
      }
    }
    // A socket that never opened has no listener waiting for the messages it may hold.
    if (this.#heldMessages.length > 0 && this.readyState !== CONNECTING) return;
    if (this.#heldError !== undefined && this.#attached.has("error")) {
      const error = this.#heldError;
      this.#heldError = undefined;
      this.#dispatch("error", { type: "error", message: error.message });
    }
    if (!this.#heldClose || this.readyState === CLOSED) return;
    // A caller that closed the socket is done with it, listening or not.
    if (!this.#attached.has("close") && this.#localCloseCode === undefined) return;
    this.readyState = CLOSED;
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
    throw new TypeError("WebSocket subprotocols are not supported by React Nitro");
  };
