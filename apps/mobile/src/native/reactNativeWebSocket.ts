import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

type ReactNativeWebSocketCtor = new (
  url: string,
  protocols?: string | ReadonlyArray<string> | null,
  options?: { readonly headers?: Readonly<Record<string, string>> },
) => Socket.WebSocketLike;

/**
 * Android ignores a close before the socket opens, and still opens it. Nothing owns that socket by
 * then, such as after a slow upgrade was retried with a ticket, so it is closed when it opens.
 */
function closingLateOpen(socket: Socket.WebSocketLike): Socket.WebSocketLike {
  const close = socket.close.bind(socket);
  socket.close = (code, reason) => {
    if (socket.readyState === 0) socket.addEventListener("open", () => close(), { once: true });
    close(code, reason);
  };
  return socket;
}

/** React Native's built-in WebSocket takes `{ headers }` as its third constructor argument. */
export const layer: Layer.Layer<Socket.WebSocketConstructor> = Layer.succeed(
  Socket.WebSocketConstructor,
  (url, options) => {
    const Ctor = globalThis.WebSocket as unknown as ReactNativeWebSocketCtor;
    if (options === undefined || typeof options === "string" || Array.isArray(options)) {
      return closingLateOpen(new Ctor(url, options));
    }
    const headers = options.headers;
    return closingLateOpen(
      headers === undefined || Object.keys(headers).length === 0
        ? new Ctor(url, options.protocols)
        : new Ctor(url, options.protocols ?? null, { headers }),
    );
  },
);
