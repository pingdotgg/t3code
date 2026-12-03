import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings } from "../hooks/useSettings";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { readProject, waitForProject } from "../state/entities";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft with content or active dictation to `project`. For an empty draft with
 * no active dictation, the caller should open the project's own draft to avoid replacing it
 * and stranding browser tabs on it.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (!composerDraftHasUserContent(store.getComposerDraft(draftId)) &&
      !hasActiveVoiceInput(composerTargetKey(draftId)))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  const fileUnder = (record: EnvironmentProject) =>
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(
        deriveLogicalProjectKeyFromSettings(
          record,
          selectProjectGroupingSettings(getClientSettings()),
        ),
        projectRef,
        draftId,
      );
  // A record the shell has not synced yet lacks the repository identity and project settings.
  const syncedRecord = readProject(projectRef);
  fileUnder(syncedRecord ?? project);
  const synced =
    syncedRecord !== null
      ? Promise.resolve()
      : waitForProject(projectRef).then(
          (record) => {
            const draft = useComposerDraftStore.getState().getDraftSession(draftId);
            if (
              draft?.promotedTo == null &&
              draft?.environmentId === projectRef.environmentId &&
              draft.projectId === projectRef.projectId
            ) {
              fileUnder(record);
            }
          },
          () => undefined,
        );
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      synced
        .then(() => retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)))
        .then((workspace) => ({ ...current, ...workspace })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
