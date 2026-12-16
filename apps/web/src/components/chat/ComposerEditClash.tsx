import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { Atom } from "effect/reactivity";
import { TriangleAlertIcon } from "lucide-react";

import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { InlineButton } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

interface EditClash {
  readonly threadId: ThreadId;
  readonly title: string;
}

type ClashShell = Pick<
  EnvironmentThreadShell,
  | "id"
  | "title"
  | "worktreePath"
  | "archivedAt"
  | "deletedAt"
  | "lineage"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "interactionMode"
  | "hasActionableProposedPlan"
  | "latestRun"
  | "runtime"
  | "remoteWorking"
>;

/**
 * Another thread of the same project is working in this thread's folder. Threads of one project
 * share its workspace root unless they have a worktree, so equal `worktreePath` is the same folder.
 * shortcut: a different project pointing at the same folder is not seen; widen the shell query if that matters.
 */
export function findEditClash(
  threads: ReadonlyArray<ClashShell>,
  self: { readonly id: ThreadId; readonly worktreePath: string | null },
): EditClash | null {
  const other = threads.find(
    (thread) =>
      thread.id !== self.id &&
      thread.worktreePath === self.worktreePath &&
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      !(
        thread.lineage.relationshipToParent === "subagent" &&
        thread.lineage.parentThreadId === self.id
      ) &&
      isThreadWorking(thread),
  );
  return other ? { threadId: other.id, title: other.title } : null;
}

const NO_CLASH_ATOM = Atom.make<EditClash | null>(null);

const editClashAtomFamily = Atom.family((key: string) => {
  const [environmentId, projectId, threadId, worktreePath] = JSON.parse(key) as [
    EnvironmentId,
    ProjectId,
    ThreadId,
    string | null,
  ];
  const projectRefs = [scopeProjectRef(environmentId, projectId)];
  return Atom.make((get) =>
    findEditClash(get(environmentThreadShells.threadShellsForProjectRefsAtom(projectRefs)), {
      id: threadId,
      worktreePath,
    }),
  ).pipe(
    Atom.withEquality(
      (previous: EditClash | null, next: EditClash | null) =>
        previous === next ||
        (previous !== null &&
          next !== null &&
          previous.threadId === next.threadId &&
          previous.title === next.title),
    ),
    Atom.setIdleTTL(60_000),
  );
});

/** Warns while this thread works, or has a draft, in a folder where another agent is working. */
export function useEditClashBannerItem(
  thread: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly id: ThreadId;
    readonly worktreePath: string | null;
  } | null,
  active: boolean,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const navigate = useNavigate();
  const clash = useAtomValue(
    thread && active
      ? editClashAtomFamily(
          JSON.stringify([thread.environmentId, thread.projectId, thread.id, thread.worktreePath]),
        )
      : NO_CLASH_ATOM,
  );
  if (!thread || !clash) return null;
  const clashRef = scopeThreadRef(thread.environmentId, clash.threadId);
  return {
    id: `edit-clash:${clash.threadId}`,
    variant: "warning",
    icon: <TriangleAlertIcon />,
    title: gt`Another agent is working in this folder`,
    description: (
      <InlineButton
        onClick={() =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(clashRef),
          })
        }
      >
        {clash.title}
      </InlineButton>
    ),
  };
}
