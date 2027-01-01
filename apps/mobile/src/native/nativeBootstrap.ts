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

/**
 * Called when the signed-in account changes, before the catalog drops its tokens, so that a launch
 * in between opens nothing for it. Not through `expo`, which Node tests cannot load.
 */
export function clearEarlySockets(): void {
  const { expo } = globalThis as {
    readonly expo?: {
      readonly modules?: { readonly T3WebSocket?: { clearEarlySockets?(): void } };
    };
  };
  expo?.modules?.T3WebSocket?.clearEarlySockets?.();
}
