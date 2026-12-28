import { expect, it } from "@effect/vitest";
import {
  isManagedTunnelProviderKind,
  RelayManagedEndpointProviderKind,
} from "@t3tools/contracts/relay";

// An upstream sync that rewrites the kinds would otherwise turn CabriCode tunnels off silently.
it("keeps the CabriCode tunnel a managed relay endpoint kind", () => {
  expect(RelayManagedEndpointProviderKind.literals.filter(isManagedTunnelProviderKind)).toEqual([
    "cloudflare_tunnel",
    "cabricode_tunnel",
  ]);
});
