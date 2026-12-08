import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadGroup } from "@t3tools/contracts";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { Atom, AtomRegistry } from "effect/reactivity";

import { useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";

/**
 * The group a group draft's first send starts its thread in, under the group's current name.
 * Undefined when the draft has no group or the machine it sends to has Thread groups off.
 */
export function draftSendGroup(
  group: ThreadGroup | undefined,
  environmentId: EnvironmentId,
): ThreadGroup | undefined {
  if (!group || !readEnvironmentThreadGroupsEnabled(environmentId)) return undefined;
  // No loaded member does not mean the group is gone: archived and older settled members are
  // not loaded. subscribeDraftThreadGroups takes the group off the draft once it is.
  return readThreadShells().find((thread) => thread.group?.id === group.id)?.group ?? group;
}

const EMPTY_CHECK_TIMEOUT_MS = 10_000;

/**
 * Whether no thread on any machine is in the group, archived and older settled threads included.
 * False when a machine cannot say: it is offline, or its server predates the query.
 */
export async function threadGroupIsEmpty(groupId: string): Promise<boolean> {
  const signal = AbortSignal.timeout(EMPTY_CHECK_TIMEOUT_MS);
  const results = await Promise.all(
    Array.from(
      enabledEnvironmentIds(appAtomRegistry.get(environmentCatalog.catalogValueAtom)),
      (environmentId) =>
        executeAtomQuery(
          appAtomRegistry,
          orchestrationEnvironment.threadGroupThreadIds({ environmentId, input: { groupId } }),
          { reportFailure: false, refresh: true, signal },
        ),
    ),
  );
  return results.every(
    (result) => result._tag === "Success" && result.value.threadIds.length === 0,
  );
}

type GroupedThread = Pick<EnvironmentThreadShell, "group">;

/**
 * Keeps unsent group drafts in step with their group as thread shells change, whoever changed
 * them: this window, another client or an agent. A draft takes the group's new name. When the
 * group's last loaded thread leaves, `isEmpty` asks every machine, because shells leave out
 * archived and older settled threads; only an empty group turns its drafts into ordinary ones.
 */
export function subscribeDraftThreadGroups(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<GroupedThread>>;
  readonly isEmpty: (groupId: string) => Promise<boolean>;
}): () => void {
  const loadedGroups = (threads: ReadonlyArray<GroupedThread>) => {
    const groups = new Map<string, ThreadGroup>();
    for (const { group } of threads)
      if (group && !groups.has(group.id)) groups.set(group.id, group);
    return groups;
  };
  const checking = new Set<string>();
  let disposed = false;
  const confirmEmpty = (groupId: string) => {
    if (checking.has(groupId)) return;
    checking.add(groupId);
    void input.isEmpty(groupId).then(
      (empty) => {
        checking.delete(groupId);
        if (!empty || disposed) return;
        // A thread may have joined while the machines answered.
        if (loadedGroups(input.registry.get(input.threadShellsAtom)).has(groupId)) return;
        useComposerDraftStore.getState().followThreadGroup(groupId, null);
      },
      () => {
        checking.delete(groupId);
      },
    );
  };
  let previous: ReadonlyArray<GroupedThread> = [];
  const unsubscribe = input.registry.subscribe(
    input.threadShellsAtom,
    (threads) => {
      const before = previous;
      previous = threads;
      const store = useComposerDraftStore.getState();
      const draftGroups = new Map<string, ThreadGroup>();
      for (const draft of Object.values(store.draftThreadsByThreadKey)) {
        if (draft.group && !draft.promotedTo) draftGroups.set(draft.group.id, draft.group);
      }
      // Shells change on every streaming tick; without a group draft there is nothing to follow.
      if (draftGroups.size === 0) return;
      const loaded = loadedGroups(threads);
      for (const [groupId, draftGroup] of draftGroups) {
        const group = loaded.get(groupId);
        if (group) {
          if (group.name !== draftGroup.name) store.followThreadGroup(groupId, group);
        } else if (before.some((thread) => thread.group?.id === groupId)) {
          confirmEmpty(groupId);
        }
      }
    },
    { immediate: true },
  );
  return () => {
    disposed = true;
    unsubscribe();
  };
}
