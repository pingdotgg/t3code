import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { requireOptionalNativeModule } from "expo";

const native = requireOptionalNativeModule<{ cancelConnecting?(socketId: number): void }>(
  "T3WebSocket",
);

type ReactNativeWebSocketCtor = new (
  url: string,
  protocols?: string | ReadonlyArray<string> | null,
  options?: { readonly headers?: Readonly<Record<string, string>> },
) => Socket.WebSocketLike;

/** React Native on Android ignores a close before the socket opens, and still opens it. */
function cancellable(socket: Socket.WebSocketLike): Socket.WebSocketLike {
  const close = socket.close.bind(socket);
  socket.close = (code, reason) => {
    if (socket.readyState === 0) {
      native?.cancelConnecting?.((socket as unknown as { readonly _socketId: number })._socketId);
    }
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
      return cancellable(new Ctor(url, options));
    }
    const headers = options.headers;
    return cancellable(
      headers === undefined || Object.keys(headers).length === 0
        ? new Ctor(url, options.protocols)
        : new Ctor(url, options.protocols ?? null, { headers }),
    );
  },
);
