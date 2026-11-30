import type { RelayManagedEndpointOrigin } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";

export class EnvironmentTunnelRecoveryRejected extends Schema.TaggedError<EnvironmentTunnelRecoveryRejected>()(
  "EnvironmentTunnelRecoveryRejected",
  {},
) {}

export const recoverEnvironmentTunnelRecord = Effect.fn(
  "relay.api.server.recoverEnvironmentTunnelRecord",
)(function* (input: {
  readonly userId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly origin: RelayManagedEndpointOrigin;
}) {
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
  const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
  const transactions = yield* RelayDb.RelayTransactions;
  const key = { userId: input.userId, environmentId: input.environmentId };

  return yield* transactions.withEnvironmentLinkLock(
    key,
    Effect.gen(function* () {
      const link = yield* links.getForUser(key);
      if (
        link === null ||
        link.environmentPublicKey !== input.environmentPublicKey ||
        link.endpoint.providerKind !== "cloudflare_tunnel"
      ) {
        return yield* new EnvironmentTunnelRecoveryRejected();
      }

      const recovered = yield* provider.provision({
        ...key,
        origin: input.origin,
        reuseReadyTunnel: true,
      });
      const tunnelId = recovered.runtime.tunnelId;
      if (
        tunnelId === undefined ||
        recovered.endpoint.httpBaseUrl !== link.endpoint.httpBaseUrl ||
        recovered.endpoint.wsBaseUrl !== link.endpoint.wsBaseUrl
      ) {
        if (tunnelId !== undefined) {
          yield* provider.release({ ...key, expectedTunnelId: tunnelId }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Failed to clean up a tunnel with a mismatched endpoint", {
                ...key,
                tunnelId,
                cause,
              }),
            ),
          );
        }
        return yield* new EnvironmentTunnelRecoveryRejected();
      }

      const enabled = yield* allocations.enableRecovery({ ...input, tunnelId });
      if (!enabled) {
        const target = yield* provider.prepareDeprovision(key);
        if (target?.tunnelId === tunnelId) {
          const currentLink = yield* links.getForUser(key);
          if (currentLink === null || currentLink.endpoint.providerKind !== "cloudflare_tunnel") {
            yield* provider.deprovision({ ...key, target }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning(
                  "Failed to clean up a tunnel after its managed link was removed",
                  {
                    ...key,
                    cause,
                  },
                ),
              ),
            );
          }
        }
        return yield* new EnvironmentTunnelRecoveryRejected();
      }
      return { endpoint: recovered.endpoint, endpointRuntime: recovered.runtime };
    }),
  );
});
