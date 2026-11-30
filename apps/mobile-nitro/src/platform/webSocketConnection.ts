import * as Socket from "effect/socket/Socket";

type EventType = "open" | "message" | "error" | "close";

interface Subscription {
  remove(): void;
}

/** The part of `react-nitro-networking`'s WebSocket this adapter drives. */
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

/** WHATWG-shaped socket over Nitro's listener-based WebSocket, for Effect's `Socket`. */
export class Connection implements Socket.WebSocketLike {
  readyState: number = CONNECTING;

  readonly #native: NativeSocket;
  readonly #listeners = new Map<EventType, Array<Listener>>();
  readonly #subscriptions: ReadonlyArray<Subscription>;
  // Nitro only keeps order between sends that were awaited, and Effect writes synchronously.
  readonly #outbox: Array<string | ArrayBuffer> = [];
  #draining = false;
  #localCloseCode: number | undefined;
  #failed = false;

  constructor(native: NativeSocket) {
    this.#native = native;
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
    this.#native.close();
  }

  async #drain(): Promise<void> {
    this.#draining = true;
    try {
      while (this.#outbox.length > 0 && this.readyState === OPEN) {
        const next = this.#outbox.shift()!;
        try {
          await this.#native.send(next);
        } catch (cause) {
          // The error listener reports terminal failures; a lost write ends the session either way.
          this.#handleError(cause instanceof Error ? cause : new Error(String(cause)));
          this.close(1006);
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
  }

  #handleMessage(data: string | ArrayBuffer): void {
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
  ): Socket.WebSocketConstructor["Service"] =>
  (url, options) => {
    if (options === undefined || (Array.isArray(options) && options.length === 0)) {
      return new Connection(open(url));
    }
    if (
      typeof options === "object" &&
      !Array.isArray(options) &&
      (options.protocols === undefined ||
        (Array.isArray(options.protocols) && options.protocols.length === 0))
    ) {
      return new Connection(open(url, options.headers));
    }
    throw new TypeError("WebSocket subprotocols are not supported by React Nitro");
  };
