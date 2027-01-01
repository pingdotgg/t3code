import type * as Socket from "effect/socket/Socket";

/**
 * Saves the URL of a socket that opened with a DPoP token in its headers. The next launch opens
 * it natively while this bundle still loads. The URL holds no credential; native code reads the
 * token from the connection catalog, and adopts only a socket with the same URL and token.
 */
export function rememberEarlySocket(
  native: { rememberEarlySocket?(url: string): void },
  socket: Socket.WebSocketLike,
  url: string,
  headers: Readonly<Record<string, string>> | undefined,
): void {
  if (!url.startsWith("wss:") || headers?.authorization?.startsWith("DPoP ") !== true) return;
  socket.addEventListener("open", () => native.rememberEarlySocket?.(url), { once: true });
}
