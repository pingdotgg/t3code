import type { GatewayPlatform } from "@t3tools/client-runtime/connection";

/**
 * How the desktop app passes a company gateway. The host adds a profile's sign-in to every
 * request this window makes to the profile's machine, sockets and images included, so nothing
 * here carries a cookie. Absent in a browser tab, which has no profile to keep one in.
 */
export function desktopGatewayPlatform(): GatewayPlatform | undefined {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.gateway;
  if (bridge === undefined) return undefined;
  return {
    begin: bridge.begin,
    present: bridge.present,
    discard: bridge.discard,
    list: bridge.list,
    fetch: async (_profileId, input, init) => {
      const response = await globalThis.fetch(input, { ...init, redirect: "manual" });
      // A redirect is the gateway asking for its sign-in. The browser hides where it leads;
      // that it happened is all the runtime reads.
      return response.type === "opaqueredirect" ? new Response(null, { status: 302 }) : response;
    },
    openWebSocket: (_profileId, url, protocols) => new WebSocket(url, protocols),
  };
}
