import {
  WebSocketUpgradeHeaders,
  type WebSocketWithUpgradeStatus,
} from "@t3tools/client-runtime/rpc";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { launchSocketSettled } from "../connection/launch-dial";

// OkHttp names the status of a refused upgrade only in the failure message,
// which React Native passes on as the close reason.
const REFUSED_UPGRADE = /^Expected HTTP 101 response but was '(\d{3})/;

type SocketListener = Parameters<Socket.WebSocketLike["addEventListener"]>[1];

/** React Native's WebSocket, unlike a browser's, takes upgrade headers as a third argument. */
const ReactNativeWebSocket: new (
  url: string,
  protocols: string | Array<string> | undefined,
  options: { readonly headers: Record<string, string> },
) => WebSocket = WebSocket;

function openWithHeaders(
  url: string,
  options: Socket.WebSocketClientOptions,
): WebSocketWithUpgradeStatus {
  const socket = new ReactNativeWebSocket(url, options.protocols, {
    headers: { ...options.headers },
  });
  let upgradeStatus: number | undefined;
  // React Native reports one failure as "error" and then "close", and only the close
  // names the status. A listener reads the status while "error" runs, so "error"
  // listeners are held here and run from this close listener, ahead of every other.
  let failure: Socket.WebSocketEvent | undefined;
  const errorListeners = new Set<SocketListener>();
  socket.addEventListener("error", (event) => {
    failure = event;
  });
  socket.addEventListener("close", (event) => {
    const status = REFUSED_UPGRADE.exec(event.reason ?? "")?.[1];
    if (status !== undefined) upgradeStatus = Number(status);
    if (failure !== undefined) for (const listener of errorListeners) listener(failure);
  });
  return {
    get readyState() {
      return socket.readyState;
    },
    get upgradeStatus() {
      return upgradeStatus;
    },
    addEventListener: (type, listener, listenerOptions) => {
      if (type === "error") errorListeners.add(listener);
      else socket.addEventListener(type, listener, listenerOptions);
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
  (url, options) => {
    const socket =
      options === undefined || typeof options === "string" || Array.isArray(options)
        ? new WebSocket(url, options)
        : openWithHeaders(url, options);
    // The UI load these release starts in a later task, after the first requests go out.
    socket.addEventListener("open", launchSocketSettled, { once: true });
    socket.addEventListener("close", launchSocketSettled, { once: true });
    return socket;
  },
).pipe(Layer.merge(Layer.succeed(WebSocketUpgradeHeaders, true)));
