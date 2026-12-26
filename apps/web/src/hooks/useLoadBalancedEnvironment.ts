import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import { chooseLoadBalancedEnvironment } from "@t3tools/client-runtime/load-balancing";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as Atom from "effect/reactivity/Atom";
import { useContext } from "react";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { serverEnvironment } from "../state/server";

// Mirrors the freshness window in chooseLoadBalancedEnvironment.
const HOST_RESOURCES_FRESH_MS = 15_000;
const EDITED_DRAFT_REFRESH_MS = 5_000;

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

// Refreshes as the draft is edited, so send finds fresh snapshots and an idle draft polls no host.
const editedDraftHostResourcesAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const [draftId, ...environmentIds] = key.split("\n") as [DraftId, ...EnvironmentId[]];
    if (environmentIds.length === 0) return;
    const snapshots = environmentIds.map((environmentId) =>
      serverEnvironment.hostResources({ environmentId, input: {} }),
    );
    for (const snapshot of snapshots) get.mount(snapshot);
    let refreshedAt = Date.now();
    get.addFinalizer(
      useComposerDraftStore.subscribe((state, previous) => {
        if (state.draftsByThreadKey[draftId] === previous.draftsByThreadKey[draftId]) return;
        const now = Date.now();
        if (now - refreshedAt < EDITED_DRAFT_REFRESH_MS) return;
        refreshedAt = now;
        for (const snapshot of snapshots) get.refresh(snapshot);
      }),
    );
  }),
);

/** Selects only for unresolved automatic drafts; `sendCandidates` are what `draftId` may move to. */
export function useLoadBalancedEnvironment(
  environmentIds: readonly EnvironmentId[],
  weights: Readonly<Record<string, number>>,
  draftId: DraftId | null,
  sendCandidates: readonly EnvironmentId[],
) {
  const registry = useContext(RegistryContext);
  useAtomMount(editedDraftHostResourcesAtom([draftId ?? "", ...sendCandidates].join("\n")));
  const refresh = (ids: readonly EnvironmentId[]) => {
    for (const environmentId of ids) {
      registry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
    }
  };
  const select = (
    snapshots: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly resources: HostResourcesSnapshot | null;
      readonly receivedAt: number;
    }>,
    now: number,
  ) =>
    chooseLoadBalancedEnvironment(
      snapshots.map((snapshot) => ({
        ...snapshot,
        weight: weights[snapshot.environmentId] ?? 50,
        alwaysOn: registry.get(serverEnvironment.configValueAtom(snapshot.environmentId))
          ?.environment.alwaysOn,
      })),
      now,
    ) as EnvironmentId | null;
  const refreshSelection = async (ids: readonly EnvironmentId[]) => {
    const now = Date.now();
    const held = ids.flatMap((environmentId) => {
      const result = registry.get(serverEnvironment.hostResources({ environmentId, input: {} }));
      return result._tag === "Success" && now - result.timestamp <= HOST_RESOURCES_FRESH_MS
        ? [{ environmentId, resources: result.value, receivedAt: result.timestamp }]
        : [];
    });
    // One missing snapshot could be the best machine, so only a full set skips the round trip.
    const selected = held.length === ids.length ? select(held, now) : null;
    if (selected !== null) return selected;
    const refreshed = await Promise.all(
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
        };
      }),
    );
    return select(refreshed, Date.now());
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
