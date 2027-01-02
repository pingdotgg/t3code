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
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { resolveSelectableModel } from "@t3tools/shared/model";

import { draftFanoutSelectionsAtom } from "../components/chat/chatViewSend";
import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { draftHasUnsentWork } from "./draftHasUnsentWork";
import type { NewThreadHandler } from "../hooks/useHandleNewThread";
import { getClientSettings, readEnvironmentSettings } from "../hooks/useSettings";
import { getAppModelOptionsForInstance } from "../modelSelection";
import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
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

/** Whether the project's model picker would let the user choose a selection. */
function modelOfferedIn({ environmentId, projectId }: ScopedProjectRef) {
  const settings = readEnvironmentSettings(environmentId);
  const entries = providerInstanceEntriesFor(
    readEnvironmentProviders(environmentId) ?? [],
    settings,
    projectId,
  );
  return ({ instanceId, model }: ModelSelection) => {
    const entry = entries.find((candidate) => candidate.instanceId === instanceId);
    return (
      entry !== undefined &&
      isProviderInstancePickerReady(entry) &&
      resolveSelectableModel(
        entry.driverKind,
        model,
        getAppModelOptionsForInstance(settings, entry),
      ) !== null
    );
  };
}

/**
 * Opens the project's own draft in place of `draftId`, with that draft's group and the picked
 * models the project can use. Otherwise the project's default applies, as for any new thread.
 */
export function openProjectDraftFrom(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  openDraft: NewThreadHandler,
) {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const draft = store.getComposerDraft(draftId);
  const explicit =
    draft?.activeProvider && hasExplicitComposerModelSelection(draft)
      ? draft.modelSelectionByProvider[draft.activeProvider]
      : undefined;
  const selectionsOn = (environmentId: EnvironmentId, threadId: ThreadId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
  const selected =
    session && appAtomRegistry.get(selectionsOn(session.environmentId, session.threadId));
  const isOffered = explicit || selected ? modelOfferedIn(projectRef) : () => false;
  const picked = explicit && isOffered(explicit) ? explicit : undefined;
  // A server without this capability hides the selection in the picker but still blocks the send.
  const several =
    selected?.every(isOffered) &&
    readEnvironment(projectRef.environmentId)?.serverConfig?.environment.capabilities
      .requiredWorktreeBootstrap === true
      ? selected
      : null;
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
