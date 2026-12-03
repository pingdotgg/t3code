import { Platform } from "react-native";

if (
  Platform.OS === "android" &&
  !(typeof process !== "undefined" && Boolean(process.env?.VITEST))
) {
  // Pre-warm Android's OkHttp client and WebView CookieManager (called unconditionally by
  // React Native's WebSocketModule.connect) off the JS thread while Hermes evaluates the bundle.
  // Uses RFC 2606 `.invalid` so DNS rejects locally without sending application traffic.
  try {
    const socket = new WebSocket("ws://t3-warmup.invalid/");
    socket.addEventListener("error", () => undefined);
    socket.addEventListener("close", () => undefined);
  } catch {
    // Ignore when WebSocket is unavailable in non-app runtimes.
  }
}
