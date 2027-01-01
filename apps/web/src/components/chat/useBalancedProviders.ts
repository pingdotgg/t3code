import {
  mergeBalancedProviders,
  providerTakesBalancedThreads,
} from "@t3tools/client-runtime/load-balancing";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import type { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { useProjects } from "../../state/entities";
import type { EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";

/**
 * The providers an Auto balance draft chooses from: its machine's, with the models of the other
 * machines it may run on. Any other draft or thread keeps its machine's own.
 */
export function useBalancedProviders(input: {
  readonly local: ReadonlyArray<ServerProvider>;
  readonly localEnvironmentId: EnvironmentId | undefined;
  readonly balanced: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly environmentById: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
  readonly providersByEnvironment: ReturnType<typeof useEnvironmentProviders>;
  readonly loadBalancingWeights: Readonly<Record<string, number>>;
}): {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly runElsewhere?: ReadonlySet<ProviderInstanceId>;
} {
  const {
    local,
    localEnvironmentId,
    balanced,
    logicalProjectEnvironments,
    environmentById,
    providersByEnvironment,
    loadBalancingWeights,
  } = input;
  const projects = useProjects();
  if (!balanced) return { providers: local };
  const others = logicalProjectEnvironments.flatMap((candidate) => {
    const { environmentId, projectId } = candidate;
    const environment = environmentById.get(environmentId);
    if (
      environmentId === localEnvironmentId ||
      projectId === null ||
      environment?.connection.phase !== "connected" ||
      (loadBalancingWeights[environmentId] ?? 50) <= 0
    )
      return [];
    const cwd = projects.find(
      (project) => project.environmentId === environmentId && project.id === projectId,
    )?.workspaceRoot;
    const settings = environment.serverConfig?.settings;
    return [
      resolveProvidersForCwd(providersByEnvironment.get(environmentId) ?? [], cwd).filter(
        (provider) => providerTakesBalancedThreads(provider, settings, projectId),
      ),
    ];
  });
  return mergeBalancedProviders(local, others);
}
