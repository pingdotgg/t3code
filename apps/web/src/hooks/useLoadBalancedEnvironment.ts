import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  chooseLoadBalancedEnvironment,
  createHostResourcesAtom,
  selectLoadBalancedEnvironment,
} from "@t3tools/client-runtime/load-balancing";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useContext } from "react";

import { serverEnvironment } from "../state/server";

const hostResourcesAtom = createHostResourcesAtom(serverEnvironment);

/** Only mounted for unresolved automatic drafts, so idle clients do not poll hosts. */
export function useLoadBalancedEnvironment(
  environmentIds: readonly EnvironmentId[],
  weights: Readonly<Record<string, number>>,
) {
  const registry = useContext(RegistryContext);
  const refresh = (ids: readonly EnvironmentId[]) => {
    for (const environmentId of ids) {
      registry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
    }
  };
  const refreshSelection = async (ids: readonly EnvironmentId[]) => {
    const candidates = await Promise.all(
      ids.map(async (environmentId) => {
        const result = await executeAtomQuery(
          registry,
          serverEnvironment.hostResources({ environmentId, input: {} }),
          { refresh: true, reportFailure: false, signal: AbortSignal.timeout(5_000) },
        );
        return {
          environmentId,
          resources: result._tag === "Success" ? result.value : null,
          receivedAt: Date.now(),
          weight: weights[environmentId] ?? 50,
          alwaysOn: registry.get(serverEnvironment.configValueAtom(environmentId))?.environment
            .alwaysOn,
        };
      }),
    );
    return chooseLoadBalancedEnvironment(candidates, Date.now()) as EnvironmentId | null;
  };
  const selection = selectLoadBalancedEnvironment(
    useAtomValue(hostResourcesAtom(environmentIds.join("\n"))),
    weights,
  );
  return { refresh, refreshSelection, ...selection };
}
