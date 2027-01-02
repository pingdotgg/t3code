import { msg } from "gt-i18n";
import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useMessages } from "../../i18n/messages.ts";

import { newChatDraftAtom } from "../../state/newChat.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";

/**
 * The folder a thread works in, its worktree or its project's, and the project's name. A
 * new-thread draft has no thread yet, so its project's folder stands in, as apps/mobile's
 * NewTaskFiles browses it.
 */
export function useThreadWorkspace(threadRef: ScopedThreadRef) {
  const thread = useAtomValue(environmentThreadDetails.threadOutlineAtom(threadRef));
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const worktreePath =
    useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef)) ??
    shell?.worktreePath ??
    null;
  const draftProjectId = useAtomValue(newChatDraftAtom, (draft) =>
    draft?.threadId === threadRef.threadId && draft.environmentId === threadRef.environmentId
      ? draft.projectId
      : null,
  );
  const projectId =
    shell?.projectId ?? thread?.projection.thread.projectId ?? draftProjectId ?? null;
  const project = useAtomValue(projectAtomOrNone(threadRef.environmentId, projectId));
  const m = useMessages();
  return {
    thread,
    isDraft: shell === null && thread === null && draftProjectId !== null,
    project,
    worktreePath,
    cwd: worktreePath ?? project?.workspaceRoot ?? null,
    projectName: project?.title ?? m(msg("Files")),
  };
}
