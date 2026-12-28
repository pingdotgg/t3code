import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import { DraftId, type DraftThreadState, useComposerDraftStore } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";

/** Register after the move so a send and any branch check wait on the same workspace read. */
export function trackDestinationWorkspace(
  draftId: DraftId,
  draft: DraftThreadState,
  projectRef: ScopedProjectRef,
) {
  const current = { envMode: draft.envMode, startFromOrigin: draft.startFromOrigin };
  const workspace = retargetDraftWorkspace(draft, projectRef).then((resolved) => ({
    ...current,
    ...resolved,
  }));
  trackPendingWorkspaceDefault(draftId, projectRef, current, workspace);
  return workspace;
}

function workspaceDefaultChanged(
  draft: DraftThreadState,
  before: ServerSettings,
  after: ServerSettings,
): boolean {
  const project = readProject(scopeProjectRef(draft.environmentId, draft.projectId));
  const previous = resolveProjectSettings(before, draft.projectId, project).settings;
  const next = resolveProjectSettings(after, draft.projectId, project).settings;
  return (
    previous.defaultThreadEnvMode !== next.defaultThreadEnvMode ||
    previous.newWorktreesStartFromOrigin !== next.newWorktreesStartFromOrigin
  );
}

/** Moves unsent drafts onto a changed workspace default, except where the user chose a workspace. */
export function startFollowingWorkspaceDefaults(): () => void {
  // Outlives a disconnect, so a default changed meanwhile still counts as a change.
  const lastSettings = new Map<EnvironmentId, ServerSettings>();
  return appAtomRegistry.subscribe(
    // The atom `retargetDraftWorkspace` reads: a sibling can publish while that one is still stale.
    environmentPresentations.presentationsAtom,
    (presentations) => {
      for (const [environmentId, { serverConfig }] of presentations) {
        const settings = serverConfig?.settings;
        if (settings === undefined) continue;
        const before = lastSettings.get(environmentId);
        lastSettings.set(environmentId, settings);
        if (before === undefined || before === settings) continue;
        const drafts = useComposerDraftStore.getState().draftThreadsByThreadKey;
        for (const [key, draft] of Object.entries(drafts)) {
          if (
            draft.environmentId !== environmentId ||
            // A pull request's checkout is where its draft belongs.
            draft.checkoutPullRequest ||
            !workspaceDefaultChanged(draft, before, settings)
          )
            continue;
          const projectRef = scopeProjectRef(draft.environmentId, draft.projectId);
          trackDestinationWorkspace(DraftId.make(key), draft, projectRef);
        }
      }
    },
    { immediate: true },
  );
}
