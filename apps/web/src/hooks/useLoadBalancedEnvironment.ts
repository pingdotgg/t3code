import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { chooseLoadBalancedEnvironment } from "@t3tools/shared/loadBalancing";
import { shellRuntime, threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useContext } from "react";

import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";

// Mirrors the freshness window in chooseLoadBalancedEnvironment.
const HOST_RESOURCES_FRESH_MS = 15_000;

/** A count, so a shell update that leaves it unchanged recomputes nothing downstream. */
const workingThreadCountAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    let count = 0;
    for (const thread of get(environmentThreadShells.environmentThreadsAtom(environmentId))) {
      if (thread.archivedAt === null && threadRuntimeIsActive(shellRuntime(thread))) count += 1;
    }
    return count;
  }).pipe(Atom.withLabel(`auto-working-thread-count:${environmentId}`)),
);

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
        alwaysOn: get(serverEnvironment.configValueAtom(environmentId))?.environment.alwaysOn,
        workingThreads: get(workingThreadCountAtom(environmentId)),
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
  }),
);

/** A fresh host reading for Auto machine selection; a failed read samples as null resources. */
export async function sampleHostForAuto(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) {
  const result = await executeAtomQuery(
    registry,
    serverEnvironment.hostResources({ environmentId, input: {} }),
    { refresh: true, reportFailure: false, signal: AbortSignal.timeout(5_000) },
  );
  return {
    environmentId,
    resources: result._tag === "Success" ? result.value : null,
    receivedAt: Date.now(),
    alwaysOn: registry.get(serverEnvironment.configValueAtom(environmentId))?.environment.alwaysOn,
    workingThreads: registry.get(workingThreadCountAtom(environmentId)),
  };
}

/** Only mounted for unresolved automatic drafts, so idle clients do not poll hosts. */
export function useLoadBalancedEnvironment(
  environmentIds: readonly EnvironmentId[],
  weights: Readonly<Record<string, number>>,
  needsClone: (environmentId: EnvironmentId) => boolean,
) {
  const registry = useContext(RegistryContext);
  const refresh = (ids: readonly EnvironmentId[]) => {
    for (const environmentId of ids) {
      registry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
    }
  };
  const refreshSelection = async (ids: readonly EnvironmentId[]) => {
    const candidates = await Promise.all(
      ids.map(async (environmentId) => ({
        ...(await sampleHostForAuto(registry, environmentId)),
        weight: weights[environmentId] ?? 50,
        needsClone: needsClone(environmentId),
      })),
    );
    return chooseLoadBalancedEnvironment(candidates, Date.now()) as EnvironmentId | null;
  };
  const { evaluatedAt, resources } = useAtomValue(hostResourcesAtom(environmentIds.join("\n")));
  const pending = resources.some((resource) => resource.pending);
  const environmentId = chooseLoadBalancedEnvironment(
    resources.map((resource) => ({
      ...resource,
      weight: weights[resource.environmentId] ?? 50,
      needsClone: needsClone(resource.environmentId),
    })),
    evaluatedAt,
  ) as EnvironmentId | null;
  return {
    refresh,
    refreshSelection,
    pending,
    environmentId,
  };
}
