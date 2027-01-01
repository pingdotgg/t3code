import {
  mergeBalancedProviders,
  providerTakesBalancedThreads,
} from "@t3tools/client-runtime/load-balancing";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";

import type { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import type { EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentsReadingEveryThread } from "./composerSend.logic";

/**
 * The providers an Auto balance draft chooses from: its machine's, with the models of the other
 * machines it may run on. Any other draft or thread keeps its machine's own. A machine counts
 * only where routing would send the draft: connected, not weighted to never, and able to read
 * every thread the draft references.
 */
export function useBalancedProviders(input: {
  readonly local: ReadonlyArray<ServerProvider>;
  readonly localEnvironmentId: EnvironmentId | undefined;
  readonly balanced: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly environmentById: ReadonlyMap<
    EnvironmentId,
    {
      readonly connection: Pick<EnvironmentPresentation["connection"], "phase">;
      readonly serverConfig: {
        readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
      } | null;
    }
  >;
  readonly providersByEnvironment: ReturnType<typeof useEnvironmentProviders>;
  readonly loadBalancingWeights: Readonly<Record<string, number>>;
  readonly referencedThreadContexts: ReadonlyArray<ThreadContextRecord>;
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
    referencedThreadContexts,
  } = input;
  const draftEnvironmentId = balanced ? (localEnvironmentId ?? null) : null;
  // Links only decide anything for a draft that references threads.
  const linkedEnvironments = useLinkedEnvironments(
    referencedThreadContexts.length > 0 ? draftEnvironmentId : null,
  );
  if (!balanced) return { providers: local };
  const machines = logicalProjectEnvironments.filter(
    ({ environmentId, projectId }) =>
      projectId !== null &&
      environmentById.get(environmentId)?.connection.phase === "connected" &&
      (loadBalancingWeights[environmentId] ?? 50) > 0,
  );
  const readers = new Set(
    environmentsReadingEveryThread({
      threadContexts: referencedThreadContexts,
      candidateEnvironmentIds: machines.map(({ environmentId }) => environmentId),
      draftEnvironmentId,
      linkedEnvironments,
    }),
  );
  const takesThreads = (machine: (typeof machines)[number]) => (provider: ServerProvider) =>
    providerTakesBalancedThreads(
      provider,
      environmentById.get(machine.environmentId)?.serverConfig?.settings,
      machine.projectId,
    );
  const here = machines.find(
    (machine) => machine.environmentId === localEnvironmentId && readers.has(machine.environmentId),
  );
  return mergeBalancedProviders(
    local,
    here ? takesThreads(here) : () => false,
    machines.flatMap((machine) =>
      machine.environmentId !== localEnvironmentId && readers.has(machine.environmentId)
        ? [(providersByEnvironment.get(machine.environmentId) ?? []).filter(takesThreads(machine))]
        : [],
    ),
  );
}
