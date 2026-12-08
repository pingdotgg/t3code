import type { EnvironmentId, ThreadGroup } from "@t3tools/contracts";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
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
  // No loaded member does not mean the group is gone: older settled members may not be loaded.
  return readThreadShells().find((thread) => thread.group?.id === group.id)?.group ?? group;
}

interface GroupChange {
  readonly thread: {
    readonly environmentId: EnvironmentId;
    readonly id: string;
    readonly group?: ThreadGroup | null | undefined;
  };
  readonly group: ThreadGroup | null;
}

/**
 * Turns open drafts for each group the successful changes emptied into ordinary drafts. A group
 * counts as emptied when no other loaded thread is still in it.
 */
export function clearEmptiedDraftGroups(
  changes: ReadonlyArray<GroupChange>,
  results: ReadonlyArray<{ readonly _tag: string }>,
): void {
  const applied = changes.filter((_, index) => results[index]?._tag === "Success");
  const moved = new Set(applied.map(({ thread }) => `${thread.environmentId}:${thread.id}`));
  const emptied = new Set(
    applied.flatMap(({ thread, group }) =>
      thread.group && thread.group.id !== group?.id ? [thread.group.id] : [],
    ),
  );
  for (const shell of readThreadShells()) {
    if (shell.group && !moved.has(`${shell.environmentId}:${shell.id}`)) {
      emptied.delete(shell.group.id);
    }
  }
  if (emptied.size === 0) return;
  const store = useComposerDraftStore.getState();
  for (const [draftId, draft] of Object.entries(store.draftThreadsByThreadKey)) {
    if (!draft.group || !emptied.has(draft.group.id) || draft.promotedTo) continue;
    store.setLogicalProjectDraftThreadId(
      draft.logicalProjectKey,
      { environmentId: draft.environmentId, projectId: draft.projectId },
      DraftId.make(draftId),
      { group: null },
    );
  }
}
