import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";

import {
  composerDraftHasUserContent,
  type ComposerThreadDraftState,
  DraftId,
  type DraftThreadState,
} from "../composerDraftStore";

/** Unsent drafts with content in the given projects, newest first. */
export function populatedDraftIds(
  state: {
    readonly draftThreadsByThreadKey: Record<string, DraftThreadState>;
    readonly draftsByThreadKey: Record<string, ComposerThreadDraftState>;
  },
  projectKeys: ReadonlySet<string>,
): DraftId[] {
  return Object.entries(state.draftThreadsByThreadKey)
    .filter(
      ([draftId, session]) =>
        session.promotedTo == null &&
        projectKeys.has(
          scopedProjectKey(scopeProjectRef(session.environmentId, session.projectId)),
        ) &&
        composerDraftHasUserContent(state.draftsByThreadKey[draftId]),
    )
    .toSorted(([, a], [, b]) => b.createdAt.localeCompare(a.createdAt))
    .map(([draftId]) => DraftId.make(draftId));
}
