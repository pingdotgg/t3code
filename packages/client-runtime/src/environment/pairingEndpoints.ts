import type { AdvertisedEndpoint, ServerDirectEndpoint } from "@t3tools/contracts";
import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";

const SERVER_DIRECT_ENDPOINT_PROVIDER = {
  id: "server-direct",
  label: "T3 Code",
  kind: "core",
  isAddon: false,
} as const;

const isHostedAppCompatible = (endpoint: AdvertisedEndpoint) =>
  endpoint.compatibility.hostedHttpsApp === "compatible";

/** Pairing endpoints for an environment this app did not spawn, from the addresses its server reports. */
export function directPairingEndpoints(
  directEndpoints: ReadonlyArray<ServerDirectEndpoint> | undefined,
): ReadonlyArray<AdvertisedEndpoint> {
  const endpoints = (directEndpoints ?? []).flatMap((endpoint) => {
    try {
      const url = new URL(endpoint.httpBaseUrl);
      return [
        createAdvertisedEndpoint({
          id: `server-direct:${endpoint.httpBaseUrl}`,
          label: url.host,
          provider: SERVER_DIRECT_ENDPOINT_PROVIDER,
          httpBaseUrl: endpoint.httpBaseUrl,
          reachability: endpoint.kind === "tailnet" ? "private-network" : "lan",
          hostedHttpsCompatibility:
            url.protocol === "https:" ? "compatible" : "mixed-content-blocked",
          source: "server",
          status: "unknown",
        }),
      ];
    } catch {
      return [];
    }
  });
  // The server reports an HTTPS address only once its Tailscale Serve URL answers as itself, so
  // list it first: the link and QR default to it over private IPs the other device may not reach.
  return [...endpoints].sort(
    (left, right) => Number(isHostedAppCompatible(right)) - Number(isHostedAppCompatible(left)),
  );
}
