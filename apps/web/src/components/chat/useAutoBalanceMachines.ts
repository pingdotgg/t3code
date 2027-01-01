import type { MachineModels } from "@t3tools/client-runtime/load-balancing";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";

import type { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { mergeEnvironmentSettings, useClientSettings } from "../../hooks/useSettings";
import { type AppModelOption, getAppModelOptionsForInstance } from "../../modelSelection";
import { type ProviderInstanceEntry, providerInstanceEntriesFor } from "../../providerInstances";
import type { EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";

export interface AutoBalanceMachine extends MachineModels<ProviderInstanceEntry, AppModelOption> {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
}

export const NO_AUTO_BALANCE_MACHINES: ReadonlyArray<AutoBalanceMachine> = [];

/** The machines automatic routing may use, each with the models its own settings offer. */
export function useAutoBalanceMachines(input: {
  readonly enabled: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly environmentById: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
  readonly providersByEnvironment: ReturnType<typeof useEnvironmentProviders>;
  readonly weights: Readonly<Record<string, number>>;
}): ReadonlyArray<AutoBalanceMachine> {
  const { enabled, logicalProjectEnvironments, environmentById, providersByEnvironment, weights } =
    input;
  const clientSettings = useClientSettings();
  if (!enabled) return NO_AUTO_BALANCE_MACHINES;
  return logicalProjectEnvironments
    .filter(
      ({ environmentId }) =>
        environmentById.get(environmentId)?.connection.phase === "connected" &&
        (weights[environmentId] ?? 50) > 0,
    )
    .toSorted((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
    })
    .map(({ environmentId, projectId }) => {
      const providers = providersByEnvironment.get(environmentId) ?? [];
      const settings = mergeEnvironmentSettings(
        environmentById.get(environmentId)?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
        clientSettings,
      );
      return {
        environmentId,
        providers,
        settings,
        instances: providerInstanceEntriesFor(providers, settings, projectId)
          .filter(
            (entry) =>
              entry.enabled &&
              entry.installed &&
              entry.status !== "error" &&
              entry.snapshot.auth.status !== "unauthenticated" &&
              entry.isAvailable,
          )
          .map((entry) => ({ entry, options: getAppModelOptionsForInstance(settings, entry) })),
      };
    });
}
