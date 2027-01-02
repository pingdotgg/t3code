import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import { draftFanoutSelectionsAtom } from "../components/chat/chatViewSend";
import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { draftHasUnsentWork } from "./draftHasUnsentWork";
import type { NewThreadHandler } from "../hooks/useHandleNewThread";
import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft with content, preparing images, pending keys or active dictation to
 * `project`. For an empty draft with none of these, the caller should use `openProjectDraftFrom`
 * to avoid replacing the project's own draft and stranding browser tabs on it.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const draft = store.getComposerDraft(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (session.environmentId !== project.environmentId &&
      pastedSecretReferenceFiles(draft?.prompt ?? "").length > 0) ||
    !draftHasUnsentWork(draftId)
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  carryFanoutSelections(session, project.environmentId);
  store.setLogicalProjectDraftThreadId(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
    projectRef,
    draftId,
  );
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((workspace) => ({
        ...current,
        ...workspace,
      })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}

/** Opens the project's own draft in place of `draftId`, with that draft's group and picked models. */
export function openProjectDraftFrom(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  openDraft: NewThreadHandler,
) {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const draft = store.getComposerDraft(draftId);
  const picked =
    draft?.activeProvider && hasExplicitComposerModelSelection(draft)
      ? draft.modelSelectionByProvider[draft.activeProvider]
      : undefined;
  const selectionsOn = (environmentId: EnvironmentId, threadId: ThreadId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
  const several =
    session && appAtomRegistry.get(selectionsOn(session.environmentId, session.threadId));
  return openDraft(projectRef, {
    ...(session?.group ? { group: session.group } : {}),
    ...(picked ? { modelSelection: picked } : {}),
    ...(picked || several
      ? {
          beforeOpen: (threadId) =>
            appAtomRegistry.set(selectionsOn(projectRef.environmentId, threadId), several),
        }
      : {}),
  });
}
