import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

// OkHttp names the status of a refused upgrade only in the failure message,
// which React Native passes on as the close reason.
const REFUSED_UPGRADE = /^Expected HTTP 101 response but was '(\d{3})/;

type SocketListener = Parameters<Socket.WebSocketLike["addEventListener"]>[1];

/** A platform socket that keeps the HTTP status of a refused upgrade, which a browser's hides. */
export interface WebSocketWithUpgradeStatus extends Socket.WebSocketLike {
  readonly upgradeStatus?: number | undefined;
  readonly earlyClaimed?: boolean | undefined;
  readonly sentBootstrapFrames?: number | undefined;
  readonly sentBootstrapFramePayloads?: ReadonlyArray<string> | undefined;
  readonly bufferOverflowed?: boolean | undefined;
  readonly bufferedMessages?: ReadonlyArray<EarlyBufferedMessage> | undefined;
}

/** How the socket opened at process start fared. Times are milliseconds before the call. */
export interface EarlyConnectionStatus {
  readonly outcome:
    | "none"
    | "pending"
    | "claimed"
    | "mismatch"
    | "refused"
    | "closed"
    | "timeout"
    | "forgotten"
    | "overflow";
  readonly startedMsAgo?: number;
  readonly openedMsAgo?: number;
  readonly sentBootstrapFrames?: number;
  readonly bufferOverflowed?: boolean;
}

export interface EarlyBufferedMessage {
  readonly type: "text" | "binary";
  /** UTF-8 string for `"text"`, base64-encoded bytes for `"binary"`. */
  readonly data: string;
}

/** React Native's WebSocket, unlike a browser's, takes upgrade headers as a third argument. */
const ReactNativeWebSocket: new (
  url: string,
  protocols: string | Array<string> | undefined,
  options: { readonly headers: Record<string, string> },
) => WebSocket = WebSocket;

export const supportsUpgradeHeaders = true;

export function hasMatchingEarlySocket(
  _url: string,
  _protocols: ReadonlyArray<string>,
  _authorization: string,
): boolean {
  return false;
}

export function setLaunchHint(_hint: string): void {}

export function forgetLaunchHint(_environmentId: string): void {}

export function forgetRelayLaunchHint(): void {}

export function earlyConnectionStatus(): EarlyConnectionStatus | undefined {
  return undefined;
}

export function openWithHeaders(
  url: string,
  options: Socket.WebSocketClientOptions,
): WebSocketWithUpgradeStatus {
  const socket = new ReactNativeWebSocket(url, options.protocols, {
    headers: { ...options.headers },
  });
  let hasOpened = false;
  let upgradeStatus: number | undefined;
  // React Native reports a refused upgrade as "error" then "close", and only "close" carries
  // the HTTP status. Hold pre-open errors until our first "close" listener parses the status.
  let failure: Socket.WebSocketEvent | undefined;
  const errorListeners = new Map<SocketListener, boolean>();

  const emitError = (event: Socket.WebSocketEvent) => {
    const snapshot = [...errorListeners.entries()];
    for (const [listener, once] of snapshot) {
      if (once) errorListeners.delete(listener);
    }
    for (const [listener] of snapshot) {
      try {
        listener(event);
      } catch {
        // One failing error listener must not prevent remaining error or close listeners from running.
      }
    }
  };

  socket.addEventListener("open", () => {
    hasOpened = true;
  });
  socket.addEventListener("error", (event) => {
    if (hasOpened) {
      emitError(event);
    } else {
      failure = event;
    }
  });
  socket.addEventListener("close", (event) => {
    if (!hasOpened) {
      const status = REFUSED_UPGRADE.exec(event.reason ?? "")?.[1];
      if (status !== undefined) upgradeStatus = Number(status);
    }
    if (failure !== undefined) {
      const pendingFailure = failure;
      failure = undefined;
      emitError(pendingFailure);
    }
  });

  return {
    get readyState() {
      return socket.readyState;
    },
    get upgradeStatus() {
      return upgradeStatus;
    },
    addEventListener: (type, listener, listenerOptions) => {
      if (type === "error") {
        if (!errorListeners.has(listener)) {
          errorListeners.set(listener, listenerOptions?.once === true);
        }
      } else {
        socket.addEventListener(type, listener, listenerOptions);
      }
    },
    removeEventListener: (type, listener) => {
      if (type === "error") errorListeners.delete(listener);
      else socket.removeEventListener(type, listener);
    },
    close: (code, reason) => socket.close(code, reason),
    send: (data) => socket.send(data),
  };
}

export const layer: Layer.Layer<Socket.WebSocketConstructor> = Layer.succeed(
  Socket.WebSocketConstructor,
  (url, options) =>
    options === undefined || typeof options === "string" || Array.isArray(options)
      ? new WebSocket(url, options)
      : openWithHeaders(url, options),
);
