import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { mapAtomCommandResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import { useGT } from "gt-react";

import { useComposerDraftStore } from "../composerDraftStore";
import { m as resolveMessage } from "../i18n/messages";
import { releaseProjectDraftUploads } from "../lib/composerDraftUploads";
import { readLocalApi } from "../localApi";
import type { SidebarProjectGroupMember } from "../sidebarProjectGrouping";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useThreadShells, waitForProjectRemoval } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { metaProjectEnvironment } from "../state/metaProjects";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { projectEnvironment } from "../state/projects";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { checkProjectAccess, reportProjectFailure } from "./useProjectGroupUpdate";

export interface ProjectRemovalTarget {
  /** The checkouts to remove. */
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
  /** Checkouts in the scope the removal was started from; equal to `members` removes all of it. */
  readonly scopeMemberCount: number;
  /** Every checkout of the project, so a draft can move to one that stays. */
  readonly allMembers: ReadonlyArray<SidebarProjectGroupMember>;
  readonly displayName: string;
}

export type ProjectRemovalOutcome =
  | { readonly _tag: "Removed"; readonly isWholeGroup: boolean }
  | { readonly _tag: "NotRemoved" };

/** Confirms and removes project checkouts. Files on disk are never touched. */
export function useProjectRemoval() {
  const gt = useGT();
  const threads = useThreadShells();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const deleteProject = useOrchestrationCommand(projectEnvironment.delete, {
    reportFailure: false,
  });
  const notRemoved: ProjectRemovalOutcome = { _tag: "NotRemoved" };

  const removeProjectMembers = async (
    target: ProjectRemovalTarget,
  ): Promise<ProjectRemovalOutcome> => {
    const { members, allMembers } = target;
    if (checkProjectAccess(members, gt("Failed to remove project"))) return notRemoved;
    const api = readLocalApi();
    if (!api) return notRemoved;

    const hasOtherMembers = members.length < allMembers.length;
    const { projectThreads, isWholeGroup, confirmationMessage } = planProjectRemoval(
      {
        members,
        groupMemberCount: target.scopeMemberCount,
        hasOtherMembers,
        displayName: target.displayName,
        threads,
        unloadedThreadCount: readUnloadedThreadCount(members, threads),
      },
      resolveMessage,
    );
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(confirmationMessage, { variant: "destructive" }),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return notRemoved;
    if (checkProjectAccess(members, gt("Failed to remove project"))) return notRemoved;

    const draftStore = useComposerDraftStore.getState();
    const remainingMember = allMembers.find(
      (candidate) =>
        !members.some(
          (member) =>
            member.environmentId === candidate.environmentId && member.id === candidate.id,
        ),
    );
    let removedAny = false;
    const removeEach = async (): Promise<boolean> => {
      for (const member of members) {
        if (checkProjectAccess([member], gt("Failed to remove project"))) return false;
        const memberThreads = projectThreads.filter(
          (thread) =>
            thread.environmentId === member.environmentId && thread.projectId === member.id,
        );
        const result = mapAtomCommandResult(
          await deleteProject({
            environmentId: member.environmentId,
            input: {
              projectId: member.id,
              force: true,
            },
          }),
          () => undefined,
        );
        if (result._tag === "Failure") {
          reportProjectFailure(gt('Failed to remove "{title}"', { title: member.title }), result);
          return false;
        }
        removedAny = true;
        const projectRef = scopeProjectRef(member.environmentId, member.id);
        await waitForProjectRemoval(projectRef);
        releaseProjectDraftUploads(
          projectRef,
          memberThreads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
        );
        const projectDraftThread = draftStore.getDraftThreadByProjectRef(projectRef);
        if (projectDraftThread && remainingMember) {
          draftStore.setDraftThreadContext(projectDraftThread.draftId, {
            projectRef: scopeProjectRef(remainingMember.environmentId, remainingMember.id),
            environmentSelection: "manual",
            loadBalancedEnvironmentId: null,
          });
        } else if (projectDraftThread) {
          draftStore.clearDraftThread(projectDraftThread.draftId);
        }
        draftStore.clearProjectDraftThreadId(projectRef);
      }
      return true;
    };
    const completed = await removeEach();
    // Workspaces list their member projects but do not observe project removals, so any
    // committed delete refreshes them, even when a later one stops the run.
    if (removedAny && primaryEnvironmentId !== null) {
      metaProjectEnvironment.refresh(appAtomRegistry, primaryEnvironmentId);
    }
    return completed ? { _tag: "Removed", isWholeGroup } : notRemoved;
  };

  return { removeProjectMembers };
}
