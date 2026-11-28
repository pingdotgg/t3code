import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { chooseLoadBalancedEnvironment } from "@t3tools/client-runtime/load-balancing";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useContext } from "react";

import { serverEnvironment } from "../../state/server";
import { loadBalancingWeight } from "../../lib/loadBalancingWeights";
import { loadBalancingCandidates } from "./new-task-load-balancing";

// Mirrors the freshness window in chooseLoadBalancedEnvironment.
const HOST_RESOURCES_FRESH_MS = 15_000;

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

/** Pass no machines unless a draft is balancing, so idle phones do not poll hosts. */
export function useLoadBalancedEnvironment(input: Parameters<typeof loadBalancingCandidates>[0]) {
  const { weights } = input;
  const environmentIds = loadBalancingCandidates(input);
  const registry = useContext(RegistryContext);
  const refresh = (ids: readonly EnvironmentId[]) => {
    for (const environmentId of ids) {
      registry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
    }
  };
  const { evaluatedAt, resources } = useAtomValue(hostResourcesAtom(environmentIds.join("\n")));
  const environmentId = chooseLoadBalancedEnvironment(
    resources.map((resource) => ({
      environmentId: resource.environmentId,
      resources: resource.resources,
      receivedAt: resource.receivedAt,
      weight: loadBalancingWeight(weights, resource.environmentId),
    })),
    evaluatedAt,
  ) as EnvironmentId | null;
  return {
    refresh,
    pending: resources.some((resource) => resource.pending),
    environmentId,
  };
}
