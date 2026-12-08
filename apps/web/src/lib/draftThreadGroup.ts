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

/** Turns open drafts for a group the user just dissolved into ordinary drafts. */
export function clearDissolvedDraftGroup(groupId: string): void {
  const store = useComposerDraftStore.getState();
  for (const [draftId, draft] of Object.entries(store.draftThreadsByThreadKey)) {
    if (draft.group?.id !== groupId || draft.promotedTo) continue;
    store.setLogicalProjectDraftThreadId(
      draft.logicalProjectKey,
      { environmentId: draft.environmentId, projectId: draft.projectId },
      DraftId.make(draftId),
      { group: null },
    );
  }
}
