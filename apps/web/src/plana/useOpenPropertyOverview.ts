import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";

import { composerDraftHasUserContent, useComposerDraftStore } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { buildDraftThreadRouteParams } from "../threadRoutes";

/** Opens a property's overview, resuming its unsent draft: Plana lists no draft rows to find it by. */
export function useOpenPropertyOverview() {
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  return (project: EnvironmentProject) => {
    const projectRef = scopeProjectRef(project.environmentId, project.id);
    const { getDraftSessionByProjectRef, getComposerDraft } = useComposerDraftStore.getState();
    const draft = getDraftSessionByProjectRef(projectRef);
    if (
      draft !== null &&
      draft.promotedTo == null &&
      composerDraftHasUserContent(getComposerDraft(draft.draftId))
    ) {
      void navigate({ to: "/draft/$draftId", params: buildDraftThreadRouteParams(draft.draftId) });
      return;
    }
    void handleNewThread(projectRef);
  };
}
