import type { EnvironmentTunnelProtocolState } from "@t3tools/contracts";

/** Clients only see names cloudflared knows, never a raw environment value. */
export function transportOverrideName(
  value: string,
): NonNullable<EnvironmentTunnelProtocolState["environmentOverride"]> {
  const name = value.trim().toLowerCase();
  return name === "auto" || name === "quic" || name === "http2" ? name : "other";
}
