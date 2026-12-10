import type { WebSocketWithUpgradeStatus } from "@t3tools/client-runtime/rpc";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

type EventType = "open" | "message" | "error" | "close";

interface Listener {
  readonly listener: (event: Socket.WebSocketEvent) => void;
  readonly once: boolean;
}

export interface ReactNativeWebSocketLike extends Socket.WebSocketLike {
  readonly url?: string | null | undefined;
  binaryType?: string;
}

export type ReactNativeWebSocketConstructor = new (
  url: string,
  protocols?: string | ReadonlyArray<string> | null,
  options?: { readonly headers?: Readonly<Record<string, string>> },
) => ReactNativeWebSocketLike;

// OkHttp's RealWebSocket.checkUpgradeSuccess reports non-101 handshake responses in this format.
const OKHTTP_UPGRADE_STATUS_RE = /Expected HTTP 101 response but was '(\d{3})(?:\s|')/;

/** Extracts the HTTP status code from OkHttp's WebSocket upgrade failure message. */
export function parseAndroidUpgradeStatus(reason: string | undefined): number | undefined {
  if (reason === undefined) return undefined;
  const match = OKHTTP_UPGRADE_STATUS_RE.exec(reason);
  if (match === null) return undefined;
  const status = Number(match[1]);
  return Number.isInteger(status) && status !== 101 ? status : undefined;
}

/**
 * Wraps React Native's Android WebSocket so upgrade headers pass in its 3rd argument and
 * OkHttp's handshake HTTP status (carried on the close event immediately after error) is
 * exposed on `upgradeStatus` before the pre-open error event reaches Effect.
 */
export class AndroidConnection implements WebSocketWithUpgradeStatus {
  upgradeStatus: number | undefined;

  readonly #raw: ReactNativeWebSocketLike;
  readonly #listeners = new Map<EventType, Array<Listener>>();
  #opened = false;
  #pendingOpenError: Socket.WebSocketEvent | undefined;

  constructor(
    WebSocketCtor: ReactNativeWebSocketConstructor,
    url: string,
    protocols?: string | ReadonlyArray<string>,
    headers?: Readonly<Record<string, string>>,
  ) {
    const protocolList =
      protocols === undefined ? null : typeof protocols === "string" ? protocols : [...protocols];
    this.#raw =
      headers === undefined
        ? protocolList === null
          ? new WebSocketCtor(url)
          : new WebSocketCtor(url, protocolList)
        : new WebSocketCtor(url, protocolList, { headers });

    this.#raw.addEventListener("open", (event) => {
      this.#opened = true;
      this.#pendingOpenError = undefined;
      this.#dispatch("open", event);
    });
    this.#raw.addEventListener("message", (event) => {
      this.#dispatch("message", event);
    });
    this.#raw.addEventListener("error", (event) => {
      if (!this.#opened) {
        // React Native's WebSocket dispatches `error` and then `close` synchronously with OkHttp's
        // message in `close.reason`. Buffer `error` until `close` sets `upgradeStatus`.
        this.#pendingOpenError = event;
        queueMicrotask(() => this.#flushPendingOpenError());
        return;
      }
      this.#dispatch("error", event);
    });
    this.#raw.addEventListener("close", (event) => {
      if (!this.#opened) {
        const reason =
          "reason" in event && typeof event.reason === "string" ? event.reason : undefined;
        this.upgradeStatus ??= parseAndroidUpgradeStatus(reason);
        this.#flushPendingOpenError();
      }
      this.#dispatch("close", event);
    });
  }

  get url(): string {
    return this.#raw.url ?? "";
  }

  get readyState(): number {
    return this.#raw.readyState;
  }

  get binaryType(): string | undefined {
    return this.#raw.binaryType;
  }

  set binaryType(value: string) {
    this.#raw.binaryType = value;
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
    this.#raw.send(data);
  }

  close(code?: number, reason?: string): void {
    this.#raw.close(code, reason);
  }

  #flushPendingOpenError(): void {
    const pending = this.#pendingOpenError;
    if (pending === undefined) return;
    this.#pendingOpenError = undefined;
    this.#dispatch("error", pending);
  }

  #dispatch(type: EventType, event: Socket.WebSocketEvent): void {
    const entries = this.#listeners.get(type);
    if (entries === undefined || entries.length === 0) return;
    this.#listeners.set(
      type,
      entries.filter((entry) => !entry.once),
    );
    for (const entry of entries) entry.listener(event);
  }
}

export function createAndroidWebSocketConstructor(
  WebSocketCtor: ReactNativeWebSocketConstructor,
): Socket.WebSocketConstructor["Service"] {
  return (url, options) =>
    options === undefined || typeof options === "string" || Array.isArray(options)
      ? new AndroidConnection(WebSocketCtor, url, options)
      : new AndroidConnection(WebSocketCtor, url, options.protocols, options.headers);
}

const nativeWebSocket =
  typeof globalThis.WebSocket === "function"
    ? (globalThis.WebSocket as unknown as ReactNativeWebSocketConstructor)
    : null;

export const supportsUpgradeHeaders = nativeWebSocket !== null;

export const layer: Layer.Layer<Socket.WebSocketConstructor> =
  nativeWebSocket === null
    ? Socket.layerWebSocketConstructorGlobal
    : Layer.succeed(
        Socket.WebSocketConstructor,
        createAndroidWebSocketConstructor(nativeWebSocket),
      );
