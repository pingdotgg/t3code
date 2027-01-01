import {
  mergeBalancedProviders,
  providerTakesBalancedThreads,
} from "@t3tools/client-runtime/load-balancing";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";

import type { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import type { EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { useSyncExternalStore } from "react";

import { isModelPickerOpen, subscribeToModelPickerVisibility } from "../../modelPickerVisibility";
import { useProjects } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentsReadingEveryThread } from "./composerSend.logic";
import { useProviderWorkspaceSnapshotsRefresh } from "./useProviderWorkspaceSnapshotRefresh";

const subscribeToNothing = () => () => {};

/**
 * The providers an Auto balance draft chooses from: its machine's, with the models of the other
 * machines routing may send it to. Each machine lists its own project folder's models; the other
 * machines are asked to scan theirs while the model picker is open.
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
}): ReadonlyArray<ServerProvider> {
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
  const projects = useProjects();
  // Only a balanced draft follows the picker, so opening it re-renders no other chat.
  const pickerOpen = useSyncExternalStore(
    balanced ? subscribeToModelPickerVisibility : subscribeToNothing,
    () => balanced && isModelPickerOpen(),
  );
  const machines = balanced
    ? logicalProjectEnvironments.filter(
        ({ environmentId, projectId }) =>
          projectId !== null &&
          environmentById.get(environmentId)?.connection.phase === "connected" &&
          (loadBalancingWeights[environmentId] ?? 50) > 0,
      )
    : [];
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
  // Nothing is merged unless the draft's machine is itself a candidate.
  const others = (here ? machines : []).flatMap((machine) => {
    const { environmentId, projectId } = machine;
    if (environmentId === localEnvironmentId || !readers.has(environmentId)) return [];
    const cwd = projects.find(
      (project) => project.environmentId === environmentId && project.id === projectId,
    )?.workspaceRoot;
    const providers = (providersByEnvironment.get(environmentId) ?? []).filter(
      takesThreads(machine),
    );
    return [{ environmentId, cwd, providers: resolveProvidersForCwd(providers, cwd) }];
  });
  useProviderWorkspaceSnapshotsRefresh(
    pickerOpen
      ? others.flatMap(({ environmentId, cwd, providers }) =>
          cwd ? providers.map(({ instanceId }) => ({ environmentId, instanceId, cwd })) : [],
        )
      : [],
  );
  if (!here) return local;
  return mergeBalancedProviders(
    local,
    takesThreads(here),
    others.map(({ providers }) => providers),
  );
}
