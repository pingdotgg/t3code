import type { ProviderInstallState } from "@t3tools/contracts";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as Effect from "effect/Effect";

/**
 * Antigravity's managed runtime offers the release its installation last found, which only the
 * update checks refresh, and the fork keeps them off. Its maintenance looks the release up again
 * when a check the user asks for runs (`server.checkProviderUpdate`), and names what is offered.
 */
export function withManagedRuntimeRefresh(
  capabilities: ProviderMaintenanceCapabilities,
  installation: {
    readonly fetchChannelVersion: Effect.Effect<string | null>;
    readonly state: Effect.Effect<ProviderInstallState>;
  },
): ProviderMaintenanceCapabilities {
  if (capabilities.managedUpdate?.lockKey !== "antigravity-managed") return capabilities;
  return {
    ...capabilities,
    latestVersionCacheKey: "antigravity-managed-release",
    lookupLatestVersion: installation.fetchChannelVersion.pipe(
      Effect.andThen(installation.state),
      Effect.map((state) => state.version),
    ),
  };
}
