import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { chooseLoadBalancedEnvironment } from "@t3tools/client-runtime/load-balancing";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useContext, useEffect, useEffectEvent } from "react";

import { loadBalancingWeight } from "../../lib/loadBalancingWeights";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import {
  type AutomaticEnvironmentMode,
  type LoadBalancingMachine,
  loadBalancingCandidates,
  nextAutomaticEnvironmentStep,
  resolveAutomaticEnvironment,
} from "./new-task-load-balancing";
import { resolveEnvironmentProjectMatch } from "./new-task-project-selection";

// Mirrors the freshness window in chooseLoadBalancedEnvironment.
const HOST_RESOURCES_FRESH_MS = 15_000;
const EMPTY_WEIGHTS: Readonly<Record<string, number>> = {};

// Keyed by content: callers derive the list every render.
const hostResourcesAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const evaluatedAt = Date.now();
    const resources = (
      environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[])
    ).map((environmentId) => {
      const result = get(serverEnvironment.hostResources({ environmentId, input: {} }));
      return {
        environmentId,
        resources: result._tag === "Success" ? result.value : null,
        receivedAt: result._tag === "Success" ? result.timestamp : 0,
        pending: result._tag === "Initial" || result.waiting,
      };
    });
    // Re-read when the next fresh snapshot ages out, so a frozen evaluatedAt never selects it.
    const nextExpiry = Math.min(
      ...resources
        .map((resource) => resource.receivedAt + HOST_RESOURCES_FRESH_MS)
        .filter((expiresAt) => expiresAt >= evaluatedAt),
    );
    if (Number.isFinite(nextExpiry)) {
      const timer = setTimeout(() => get.refreshSelf(), nextExpiry - evaluatedAt + 1);
      get.addFinalizer(() => clearTimeout(timer));
    }
    return { evaluatedAt, resources };
  }).pipe(Atom.withLabel("mobile:new-task:host-resources")),
);

export type AutomaticEnvironmentStep = {
  readonly kind: "move" | "settle";
  readonly environmentId: EnvironmentId;
};

/**
 * Load balancing for one new-task draft. Kept out of the provider so the
 * provider's own values stay memoized by the React Compiler.
 */
export function useAutomaticEnvironment(input: {
  readonly environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly selectedProject: EnvironmentProject | null;
  readonly isScratchDraft: boolean;
  readonly connectedEnvironments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connectionState: EnvironmentConnectionPhase;
  }>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>;
  readonly mode: AutomaticEnvironmentMode | null;
  readonly openedForDraft: boolean;
  readonly resolvedEnvironmentId: EnvironmentId | null;
  readonly hasAttachments: boolean;
  readonly hasWorkspaceChoice: boolean;
  readonly submitting: boolean;
  /** The draft is on screen and not between machines. */
  readonly canMove: boolean;
  readonly provider: Parameters<typeof loadBalancingCandidates>[0]["provider"];
  readonly referencedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly onStep: (step: AutomaticEnvironmentStep) => void;
}) {
  const registry = useContext(RegistryContext);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const preferences = AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : null;
  const weights = preferences?.loadBalancingWeights ?? EMPTY_WEIGHTS;
  const enabled =
    preferences !== null &&
    preferences.loadBalancingEnabled !== false &&
    input.environments.length > 1;
  const state = resolveAutomaticEnvironment({
    enabled,
    mode: input.mode,
    openedForDraft: input.openedForDraft,
    resolvedEnvironmentId: input.resolvedEnvironmentId,
    hasAttachments: input.hasAttachments,
    hasWorkspaceChoice: input.hasWorkspaceChoice,
    submitting: input.submitting,
  });
  const balancing = state.balancing && input.canMove;
  const rechecksBeforeSend = state.rechecksBeforeSend && input.canMove;
  // Kept while settled too, so the send can sample the same machines again.
  const machines: LoadBalancingMachine[] = rechecksBeforeSend
    ? input.environments.flatMap((environment) => {
        const projectId = input.isScratchDraft
          ? null
          : (resolveEnvironmentProjectMatch(
              input.projects.filter(
                (project) => project.environmentId === environment.environmentId,
              ),
              input.selectedProject,
            )?.id ?? null);
        if (!input.isScratchDraft && projectId === null) return [];
        return [
          {
            environmentId: environment.environmentId,
            projectId,
            connectionState:
              input.connectedEnvironments.find(
                (candidate) => candidate.environmentId === environment.environmentId,
              )?.connectionState ?? null,
            serverConfig: input.serverConfigs.get(environment.environmentId) ?? null,
          },
        ];
      })
    : [];
  // A machine still on its first connection, or without its config, may yet qualify.
  const machinesSettling = machines.some(
    (machine) =>
      machine.connectionState === "connecting" ||
      (machine.connectionState === "connected" && machine.serverConfig === null),
  );
  // Without candidates nothing is sampled, so idle phones do not poll hosts.
  const candidates = loadBalancingCandidates({
    machines,
    weights,
    provider: input.provider,
    referencedEnvironmentIds: input.referencedEnvironmentIds,
  });
  const { evaluatedAt, resources } = useAtomValue(
    hostResourcesAtom(balancing ? candidates.join("\n") : ""),
  );
  const chosenEnvironmentId = chooseLoadBalancedEnvironment(
    resources.map((resource) => ({
      environmentId: resource.environmentId,
      resources: resource.resources,
      receivedAt: resource.receivedAt,
      weight: loadBalancingWeight(weights, resource.environmentId),
    })),
    evaluatedAt,
  ) as EnvironmentId | null;
  const pending = balancing && (resources.some((resource) => resource.pending) || machinesSettling);
  const step = nextAutomaticEnvironmentStep({
    balancing,
    pending,
    chosenEnvironmentId,
    currentEnvironmentId: input.selectedProject?.environmentId ?? null,
  });
  const stepKind = step.kind === "wait" ? null : step.kind;
  const stepEnvironmentId = step.kind === "wait" ? null : step.environmentId;
  const applyStep = useEffectEvent((next: AutomaticEnvironmentStep) => input.onStep(next));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load samples arrive asynchronously from each machine; the draft follows the best one until they are all in
  useEffect(() => {
    if (stepKind === null || stepEnvironmentId === null) return;
    // Applied after the commit, so a step that a newer sample replaces never runs.
    const timer = setTimeout(() => applyStep({ kind: stepKind, environmentId: stepEnvironmentId }));
    return () => clearTimeout(timer);
  }, [stepKind, stepEnvironmentId]);

  /** Fresh samples of the draft's machines; null when it should stay where it is. */
  const chooseBeforeSend = async (): Promise<EnvironmentId | null> => {
    if (!rechecksBeforeSend || candidates.length === 0) return null;
    const samples = await Promise.all(
      candidates.map(async (environmentId) => {
        const result = await executeAtomQuery(
          registry,
          serverEnvironment.hostResources({ environmentId, input: {} }),
          { refresh: true, reportFailure: false, signal: AbortSignal.timeout(5_000) },
        );
        return {
          environmentId,
          resources: result._tag === "Success" ? result.value : null,
          receivedAt: Date.now(),
          weight: loadBalancingWeight(weights, environmentId),
        };
      }),
    );
    return chooseLoadBalancedEnvironment(samples, Date.now()) as EnvironmentId | null;
  };

  return {
    enabled,
    automatic: state.automatic,
    balancing: state.balancing,
    rechecksBeforeSend,
    chooseBeforeSend,
    pending,
    refresh: (environmentIds: ReadonlyArray<EnvironmentId>) => {
      for (const environmentId of environmentIds) {
        registry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
      }
    },
  };
}
