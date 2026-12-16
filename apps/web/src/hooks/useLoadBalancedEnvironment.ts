import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  chooseLoadBalancedEnvironment,
  planLoadBalancedSlots,
} from "@t3tools/client-runtime/load-balancing";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { AgentSlotScope, EnvironmentId, HostResourcesSnapshot } from "@t3tools/contracts";
import { DEFAULT_AGENT_SLOT_SETTINGS } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { useContext } from "react";

import { serverEnvironment } from "../state/server";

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
        alwaysOn: get(serverEnvironment.configValueAtom(environmentId))?.environment.alwaysOn,
        pending: result._tag === "Initial" || result.waiting,
        failed: result._tag === "Failure",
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

/**
 * The arsenal and queue length are server settings, so they must be written before the work is
 * dispatched. Only changed values are sent; a client that never sends writes nothing.
 */
async function applySlotPlan(
  registry: AtomRegistry.AtomRegistry,
  candidates: ReadonlyArray<{
    environmentId: EnvironmentId;
    resources: HostResourcesSnapshot | null;
    receivedAt: number;
    weight: number;
    alwaysOn?: boolean | undefined;
  }>,
  scope: AgentSlotScope,
): Promise<void> {
  const plan = planLoadBalancedSlots(candidates, Date.now());
  await Promise.all(
    plan.map(async (entry) => {
      const environmentId = entry.environmentId as EnvironmentId;
      const current = registry.get(serverEnvironment.configValueAtom(environmentId))?.settings
        .agentSlots;
      if (
        current?.enabled === true &&
        current.scope === scope &&
        current.slots === entry.slots &&
        current.queueLength === entry.queueLength
      ) {
        return;
      }
      await runAtomCommand(
        registry,
        serverEnvironment.updateSettings,
        {
          environmentId,
          input: {
            patch: {
              agentSlots: {
                ...(current ?? DEFAULT_AGENT_SLOT_SETTINGS),
                enabled: true,
                scope,
                slots: entry.slots,
                queueLength: entry.queueLength,
                staleRunMinutes:
                  current?.staleRunMinutes ?? DEFAULT_AGENT_SLOT_SETTINGS.staleRunMinutes,
              },
            },
          },
        },
        { reportFailure: false },
      );
    }),
  );
}

/** Only mounted for unresolved automatic drafts, so idle clients do not poll hosts. */
export function useLoadBalancedEnvironment(
  environmentIds: readonly EnvironmentId[],
  weights: Readonly<Record<string, number>>,
  slotScope: AgentSlotScope = "all",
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
    await applySlotPlan(registry, candidates, slotScope);
    return chooseLoadBalancedEnvironment(candidates, Date.now()) as EnvironmentId | null;
  };
  const { evaluatedAt, resources } = useAtomValue(hostResourcesAtom(environmentIds.join("\n")));
  const pending = resources.some((resource) => resource.pending);
  const environmentId = chooseLoadBalancedEnvironment(
    resources.map((resource) => ({
      ...resource,
      weight: weights[resource.environmentId] ?? 50,
    })),
    evaluatedAt,
  ) as EnvironmentId | null;
  return {
    refresh,
    refreshSelection,
    pending,
    environmentId,
    failed: !pending && environmentId === null && resources.some((resource) => resource.failed),
  };
}
