import * as NetAddress from "effect/net/NetAddress";

/** The URL local agents use to reach this server's `/mcp` route. */
export const httpMcpEndpoint = (address: NetAddress.SocketAddress): string => {
  if (!NetAddress.isInetAddress(address)) return "http://127.0.0.1/mcp";
  const host = NetAddress.isUnspecified(address.address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address.address));
  return `http://${host}:${address.port}/mcp`;
};
