import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { Platform } from "react-native";

type ReactNativeWebSocketCtor = new (
  url: string,
  protocols?: string | ReadonlyArray<string> | null,
  options?: { readonly headers?: Readonly<Record<string, string>> },
) => Socket.WebSocketLike;

/** React Native's built-in WebSocket accepts `{ headers }` as its third constructor argument. */
export const supportsHeaders: boolean = Platform.OS === "android" || Platform.OS === "ios";

export function makeReactNativeWebSocketLayer(
  Ctor: ReactNativeWebSocketCtor = globalThis.WebSocket as unknown as ReactNativeWebSocketCtor,
): Layer.Layer<Socket.WebSocketConstructor> {
  return Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
    if (options === undefined || typeof options === "string" || Array.isArray(options)) {
      return new Ctor(url, options);
    }
    const headers =
      options.headers !== undefined && Object.keys(options.headers).length > 0
        ? options.headers
        : undefined;
    return headers === undefined
      ? new Ctor(url, options.protocols)
      : new Ctor(url, options.protocols ?? null, { headers });
  });
}

export const layer: Layer.Layer<Socket.WebSocketConstructor> = supportsHeaders
  ? makeReactNativeWebSocketLayer()
  : Socket.layerWebSocketConstructorGlobal;
