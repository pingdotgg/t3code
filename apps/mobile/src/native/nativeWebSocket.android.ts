import type { WebSocketWithUpgradeStatus } from "@t3tools/client-runtime/rpc";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

/** React Native's WebSocket: an EventTarget that takes upgrade headers in its 3rd argument. */
export type ReactNativeWebSocketConstructor = new (
  url: string,
  protocols?: string | ReadonlyArray<string> | null,
  options?: { readonly headers: Readonly<Record<string, string>> },
) => Socket.WebSocketLike & { dispatchEvent(event: Socket.WebSocketEvent): boolean };

// OkHttp's RealWebSocket.checkUpgradeSuccess reports non-101 handshake responses in this format.
const OKHTTP_UPGRADE_STATUS_RE = /Expected HTTP 101 response but was '(\d{3})[\s']/;

/**
 * Passes upgrade headers to React Native's Android WebSocket and exposes a refused handshake's
 * HTTP status on `upgradeStatus`. Sockets without headers use the native class unchanged.
 */
export function createAndroidWebSocketConstructor(
  NativeWebSocket: ReactNativeWebSocketConstructor,
): Socket.WebSocketConstructor["Service"] {
  // RN's `websocketFailed` dispatches `error`, then synchronously `close` with OkHttp's message as
  // its reason. Effect reads the status in its `error` handler, so hold a pre-open `error` until
  // that `close` arrives (or a microtask passes, should it never come).
  class HeaderWebSocket extends NativeWebSocket implements WebSocketWithUpgradeStatus {
    upgradeStatus: number | undefined;
    #opened = false;
    #pendingError: Socket.WebSocketEvent | undefined;

    override dispatchEvent(event: Socket.WebSocketEvent): boolean {
      if (this.#opened) return super.dispatchEvent(event);
      if (event.type === "open") this.#opened = true;
      if (event.type === "error") {
        this.#pendingError = event;
        queueMicrotask(() => this.#flushError());
        return true;
      }
      if (event.type === "close") {
        const status = OKHTTP_UPGRADE_STATUS_RE.exec(event.reason ?? "")?.[1];
        if (status !== undefined) this.upgradeStatus = Number(status);
        this.#flushError();
      }
      return super.dispatchEvent(event);
    }

    #flushError(): void {
      const pending = this.#pendingError;
      this.#pendingError = undefined;
      if (pending !== undefined) super.dispatchEvent(pending);
    }
  }

  return (url, options) => {
    if (options === undefined || typeof options === "string" || Array.isArray(options)) {
      return new NativeWebSocket(url, options);
    }
    return options.headers === undefined
      ? new NativeWebSocket(url, options.protocols)
      : new HeaderWebSocket(url, options.protocols ?? null, { headers: options.headers });
  };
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
