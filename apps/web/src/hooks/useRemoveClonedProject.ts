import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useRouter } from "@tanstack/react-router";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useMessages, msg } from "gt-react";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { releaseComposerDraftUploads } from "../lib/composerDraftUploads";
import { draftHasUnsentWork } from "../lib/draftHasUnsentWork";
import { waitForProjectRemoval } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../components/ui/toast";

export function useRemoveClonedProject() {
  const m = useMessages();
  const router = useRouter();
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });

  return async (projectRef: ScopedProjectRef) => {
    const draftStore = useComposerDraftStore.getState();
    const result = await deleteProject({
      environmentId: projectRef.environmentId,
      // Leave deletion unforced so a thread created since the failed clone cannot be silently deleted.
      input: { projectId: projectRef.projectId },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to remove project")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
      return false;
    }
    await waitForProjectRemoval(projectRef);
    // Re-read the route after deletion; the user may have left this project.
    const routeParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    const routeTarget = resolveThreadRouteTarget(routeParams);
    let clearedOpenDraft = false;
    const drafts = Object.entries(useComposerDraftStore.getState().draftThreadsByThreadKey);
    for (const [key, draft] of drafts) {
      if (
        draft.environmentId !== projectRef.environmentId ||
        draft.projectId !== projectRef.projectId
      ) {
        continue;
      }
      const draftId = DraftId.make(key);
      // A draft without its project asks for another one before it can be sent.
      if (draft.promotedTo == null && draftHasUnsentWork(draftId)) continue;
      releaseComposerDraftUploads(draftId);
      draftStore.clearDraftThread(draftId);
      if (routeTarget?.kind === "draft" && routeTarget.draftId === draftId) clearedOpenDraft = true;
    }
    if (clearedOpenDraft) void router.navigate({ to: "/", replace: true });
    return true;
  };
}
