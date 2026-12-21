import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

// The DOM declaration omits React Native's third constructor argument.
const NativeWebSocket: new (
  url: string,
  protocols?: string | string[],
  options?: { headers?: Readonly<Record<string, string>> | undefined },
) => WebSocket = WebSocket;

class AndroidWebSocket extends NativeWebSocket {
  override close(code?: number, reason?: string) {
    // React Native registers the socket in Android's native map only on open.
    // A close during the handshake can miss it even though JS enters CLOSING.
    if (this.readyState === this.CONNECTING) {
      this.addEventListener("open", () => super.close(code, reason), { once: true });
    }
    super.close(code, reason);
  }
}

export const layer = Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
  if (typeof options === "object" && !Array.isArray(options)) {
    return new AndroidWebSocket(url, options.protocols, { headers: options.headers });
  }
  return new AndroidWebSocket(url, options);
});
