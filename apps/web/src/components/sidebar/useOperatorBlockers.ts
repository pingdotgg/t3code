import { useAtomValue } from "@effect/atom-react";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  selectOperatorBlockers,
  type OperatorUsageHold,
} from "@t3tools/client-runtime/state/operator-blockers";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";

import { useServerConfigs } from "../../state/entities";
import { useManualSteps } from "../../state/manualSteps";
import { serverEnvironment } from "../../state/server";

/**
 * The Usage page's holds, read for every connected machine that serves them. Atoms notify by
 * reference, so the list hands back its previous value while it says the same thing.
 */
const usageHoldsAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const next = (JSON.parse(environmentIdsKey) as ReadonlyArray<EnvironmentId>).flatMap(
      (environmentId): OperatorUsageHold[] => {
        const config = get(serverEnvironment.configValueAtom(environmentId));
        if (config?.environment.capabilities.usageHolds !== true) return [];
        const holds = AsyncResult.getOrElse(
          get(serverEnvironment.usageHolds({ environmentId, input: {} })),
          () => null,
        )?.holds;
        return (holds ?? []).flatMap((hold) => {
          const provider = config.providers.find(
            (candidate) => candidate.instanceId === hold.instanceId,
          );
          return provider
            ? [
                {
                  environmentId,
                  machine: config.environment.label,
                  instanceId: hold.instanceId,
                  accountName: resolveProviderInstanceDisplayName(provider),
                  hold,
                },
              ]
            : [];
        });
      },
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<OperatorUsageHold>>());
    return previous !== null && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
  }).pipe(Atom.withLabel(`web:sidebar-needs-you:usage-holds:${environmentIdsKey}`)),
);

/**
 * The machines the user may release holds on: the same permission as each row's own button. A
 * string, so the atom hands back the same value while the answer holds.
 */
const retryableEnvironmentsAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) =>
    JSON.stringify(
      (JSON.parse(environmentIdsKey) as ReadonlyArray<EnvironmentId>).filter((environmentId) =>
        get(serverEnvironment.retryUsageLimit.permissionAtom(environmentId)),
      ),
    ),
  ).pipe(Atom.withLabel(`web:sidebar-needs-you:retryable-environments:${environmentIdsKey}`)),
);

/** What stops agents until the user acts, ranked under the threads that wait on them. */
export function useOperatorBlockers<Thread>(threads: ReadonlyArray<Thread>) {
  const serverConfigs = useServerConfigs();
  const environmentIdsKey = JSON.stringify([...serverConfigs.keys()]);
  const usageHolds = useAtomValue(usageHoldsAtom(environmentIdsKey));
  const retryable = useAtomValue(retryableEnvironmentsAtom(environmentIdsKey));
  const state = useManualSteps().state;
  const manualSteps = state?.view ?? null;
  return {
    repairs: state?.repairs ?? [],
    ...selectOperatorBlockers({
      threads,
      manualSteps,
      memoryStarvations: state?.memoryStarvations ?? [],
      usageHolds,
      canRetryHold: (hold) =>
        (JSON.parse(retryable) as ReadonlyArray<string>).includes(hold.environmentId),
    }),
  };
}
