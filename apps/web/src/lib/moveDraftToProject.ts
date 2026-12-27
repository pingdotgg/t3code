import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { hasPendingKeys } from "../components/chat/pendingKeys";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings } from "../hooks/useSettings";
import type { NewThreadHandler } from "../hooks/useHandleNewThread";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { trackDestinationWorkspace } from "./followWorkspaceDefaults";
import { readDraftEnvironmentSelection, readDraftProject } from "./newThreadProject";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

export function switchDraftProject(
  draftId: DraftId,
  picked: EnvironmentProject,
  openProjectDraft: NewThreadHandler,
  scratch = false,
) {
  const session = useComposerDraftStore.getState().getDraftSession(draftId);
  const manualEnvironmentId =
    session?.environmentSelection === "manual" ? session.environmentId : null;
  const { project, manualEnvironment } = scratch
    ? { project: picked, manualEnvironment: picked.environmentId === manualEnvironmentId }
    : readDraftProject(picked, manualEnvironmentId);
  if (moveDraftToProject(draftId, project, manualEnvironment)) return;
  return openProjectDraft(scopeProjectRef(project.environmentId, project.id), {
    ...(session?.group ? { group: session.group } : {}),
    ...(manualEnvironment ? { environmentSelection: "manual" } : {}),
  });
}

/**
 * Moves an unsent draft with content, preparing images, pending keys or active dictation to
 * `project`. For an empty draft with none of these, the caller should open the project's own
 * draft to avoid replacing it and stranding browser tabs on it.
 */
export function moveDraftToProject(
  draftId: DraftId,
  project: EnvironmentProject,
  machineExplicit = false,
): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const draft = store.getComposerDraft(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (session.environmentId !== project.environmentId &&
      pastedSecretReferenceFiles(draft?.prompt ?? "").length > 0) ||
    (!composerDraftHasUserContent(draft) &&
      countPreparingComposerImages(composerTargetKey(draftId)) === 0 &&
      !hasPendingKeys(composerTargetKey(draftId)) &&
      !hasActiveVoiceInput(composerTargetKey(draftId)))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  carryFanoutSelections(session, project.environmentId);
  const settings = getClientSettings();
  const logicalProjectKey = deriveLogicalProjectKeyFromSettings(
    project,
    selectProjectGroupingSettings(settings),
  );
  store.setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, draftId, {
    environmentSelection: readDraftEnvironmentSelection(
      project,
      settings.projectDefaultEnvironmentIds?.[logicalProjectKey],
      machineExplicit ? "manual" : "auto",
    ),
    loadBalancedEnvironmentId: null,
  });
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    trackDestinationWorkspace(draftId, session, projectRef);
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
