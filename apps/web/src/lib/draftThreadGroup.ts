import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadGroup } from "@t3tools/contracts";
import type { Atom, AtomRegistry } from "effect/reactivity";

import { useComposerDraftStore } from "../composerDraftStore";
import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";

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
  // not loaded. subscribeDraftThreadGroups takes the group off the draft when it is.
  return readThreadShells().find((thread) => thread.group?.id === group.id)?.group ?? group;
}

type GroupedThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "group">;

const threadKey = (thread: GroupedThread) => `${thread.environmentId}:${thread.id}`;

/**
 * Keeps unsent group drafts in step with their group as thread shells change, whoever changed
 * them: this window, another client or an agent. A draft takes the group's new name, and becomes
 * an ordinary draft once the group's last loaded thread leaves it.
 */
export function subscribeDraftThreadGroups(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<GroupedThread>>;
  readonly threadGroupsEnabled: (environmentId: EnvironmentId) => boolean;
}): () => void {
  let previous: ReadonlyArray<GroupedThread> = [];
  return input.registry.subscribe(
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
      const loaded = new Map<string, ThreadGroup>();
      for (const thread of threads) {
        if (thread.group && !loaded.has(thread.group.id)) loaded.set(thread.group.id, thread.group);
      }
      let present: Set<string> | undefined;
      for (const [groupId, draftGroup] of draftGroups) {
        const group = loaded.get(groupId);
        if (group) {
          if (group.name !== draftGroup.name) store.followThreadGroup(groupId, group);
          continue;
        }
        present ??= new Set(threads.map(threadKey));
        // Only a thread that is still listed has left the group. One that was archived, deleted
        // or unloaded may still be in it, and a machine with Thread groups off hides its groups.
        const emptied = before.some(
          (thread) =>
            thread.group?.id === groupId &&
            present!.has(threadKey(thread)) &&
            input.threadGroupsEnabled(thread.environmentId),
        );
        if (emptied) store.followThreadGroup(groupId, null);
      }
    },
    { immediate: true },
  );
}
