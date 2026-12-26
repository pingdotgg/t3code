import * as ProviderRegistry from "../ProviderRegistry.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";

const makeProviderRegistryMock = (
  providers: ReadonlyArray<ServerProvider> = [],
  refreshed = providers,
): ProviderRegistry.ProviderRegistry["Service"] => ({
  getProviders: Effect.succeed(providers),
  refresh: () => Effect.succeed(providers),
  refreshInstance: () => Effect.succeed(refreshed),
  reloadSecretsAndRefresh: () => Effect.succeed(providers),
  rebuildMissingAndRefresh: Effect.succeed(providers),
  applySecretAndRefresh: () => Effect.succeed(providers),
  prepareUpdate: () => Effect.void,
  refreshAfterUpdate: () => Effect.succeed(providers),
  refreshWorkspaceSnapshot: () => Effect.succeed(providers),
  rescanWorkspace: () => Effect.void,
  preloadAdapter: () => Effect.void,
  runtimeModeLimits: () => Effect.succeed([]),
  invalidateModelCaches: () => Effect.void,
  refreshModelCatalog: Effect.void,
  refreshUsageLimits: () => Effect.void,
  getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
    Effect.succeed(makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null })),
  setProviderMaintenanceActionState: () => Effect.succeed(providers),
  streamChanges: Stream.empty,
});

/** `refreshed` is what refreshing one instance reports, when its check finds a change. */
export const layer = (
  providers: ReadonlyArray<ServerProvider> = [],
  refreshed?: ReadonlyArray<ServerProvider>,
) =>
  Layer.succeed(ProviderRegistry.ProviderRegistry, makeProviderRegistryMock(providers, refreshed));

export const codexLogin: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  status: "ready",
  version: null,
  auth: { status: "authenticated", email: "user@example.com", workspaceId: "work" },
  checkedAt: "2026-01-01T00:00:00Z",
  models: [],
  slashCommands: [],
  skills: [],
};
