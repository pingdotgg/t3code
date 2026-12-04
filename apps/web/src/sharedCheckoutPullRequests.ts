import {
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { OrchestrationV2ThreadShell, ProjectId } from "@t3tools/contracts";

/**
 * Pull requests linked by the threads that work in a project's own checkout. Its branch is shared,
 * so one of these found on it belongs to the threads that linked it. Mirrors the owners the server
 * uses when it saves a thread's branch pull request.
 */
export function sharedCheckoutPullRequestKeys(
  threads: Iterable<
    Pick<
      OrchestrationV2ThreadShell,
      "projectId" | "worktreePath" | "archivedAt" | "lineage" | "pullRequests"
    >
  >,
  projectId: ProjectId,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const thread of threads) {
    if (
      thread.projectId !== projectId ||
      thread.worktreePath !== null ||
      thread.archivedAt !== null ||
      thread.lineage.relationshipToParent === "subagent"
    ) {
      continue;
    }
    for (const link of visibleThreadPullRequests(thread.pullRequests ?? [])) {
      keys.add(threadPullRequestKeyOf(link));
    }
  }
  return keys;
}
