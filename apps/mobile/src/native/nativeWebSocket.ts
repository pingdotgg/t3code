import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { Platform } from "react-native";

export const supportsHeaders = Platform.OS === "android";

// The DOM declaration omits React Native's third constructor argument.
const NativeWebSocket: new (
  url: string,
  protocols?: string | string[],
  options?: { headers?: Readonly<Record<string, string>> | undefined },
) => WebSocket = WebSocket;

export const layer = Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
  if (typeof options === "object" && !Array.isArray(options)) {
    return new NativeWebSocket(url, options.protocols, { headers: options.headers });
  }
  return new WebSocket(url, options);
});
