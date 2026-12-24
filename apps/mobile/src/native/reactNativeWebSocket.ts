import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

type ReactNativeWebSocketCtor = new (
  url: string,
  protocols?: string | ReadonlyArray<string> | null,
  options?: { readonly headers?: Readonly<Record<string, string>> },
) => Socket.WebSocketLike;

/** React Native's built-in WebSocket takes `{ headers }` as its third constructor argument. */
export const layer: Layer.Layer<Socket.WebSocketConstructor> = Layer.succeed(
  Socket.WebSocketConstructor,
  (url, options) => {
    const Ctor = globalThis.WebSocket as unknown as ReactNativeWebSocketCtor;
    if (options === undefined || typeof options === "string" || Array.isArray(options)) {
      return new Ctor(url, options);
    }
    const headers = options.headers;
    return headers === undefined || Object.keys(headers).length === 0
      ? new Ctor(url, options.protocols)
      : new Ctor(url, options.protocols ?? null, { headers });
  },
);
