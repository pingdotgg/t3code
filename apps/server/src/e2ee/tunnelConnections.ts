/**
 * Decrypted tunnel connections have no network addresses of their own. This records what the
 * outer WebSocket that carried each one had, for code that reads a connection's addresses.
 */
export interface TunnelOrigin {
  /** The client IP the outer upgrade resolved to, as auth would have recorded it. */
  readonly clientIpAddress: string | undefined;
  /** The listener port the outer upgrade arrived on. */
  readonly localPort: number | undefined;
  /** Whether the outer upgrade came over a private route; see `isDirectRouteRequest`. */
  readonly direct: boolean;
  /** Whether the outer upgrade came straight from a Tailscale peer. */
  readonly tailscalePeer: boolean;
  /** `spkiPin` of the key the device proved in the tunnel's handshake, if it has one. */
  readonly tunnelKey?: string;
}

const origins = new WeakMap<object, TunnelOrigin>();

export const markTunnelConnection = (connection: object, origin: TunnelOrigin) => {
  origins.set(connection, origin);
};

export const tunnelOrigin = (connection: object | null | undefined): TunnelOrigin | undefined =>
  connection ? origins.get(connection) : undefined;
