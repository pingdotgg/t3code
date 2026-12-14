import { CommandId, type ThreadId } from "@t3tools/contracts";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "./ThreadManagementService.ts";

// The agent waits for its branch name; a rate-limited provider would hold it for minutes.
export const WORKTREE_BRANCH_NAME_TIMEOUT = "20 seconds" as const;

const TEMPORARY_BRANCH_HEX_SUFFIX_PATTERN = /(?:^|[/-])[0-9a-f]{8}$/i;

export function isLikelyTemporaryWorktreeBranch(branch: string): boolean {
  const normalized = branch.trim();
  return (
    isTemporaryWorktreeBranch(normalized) || TEMPORARY_BRANCH_HEX_SUFFIX_PATTERN.test(normalized)
  );
}

const branchRenameFailurePrefix = (branch: string) =>
  `Could not rename the worktree branch, so it stays ${branch}.`;

export function branchRenameFailureNoticeMessage(branch: string, error: unknown): string {
  return `${branchRenameFailurePrefix(branch)} ${error instanceof Error ? error.message : String(error)}`;
}

export function matchesBranchRenameFailureNotice(message: string, branch: string): boolean {
  return message.startsWith(branchRenameFailurePrefix(branch));
}

export const syncRenamedWorktreeBranch = Effect.fn(
  "worktreeBranchRename.syncRenamedWorktreeBranch",
)(function* (input: {
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly commandIdPrefix: string;
  readonly threadId: ThreadId;
  readonly worktreePath: string;
  readonly oldBranch: string;
  readonly newBranch: string;
}) {
  yield* input.threads
    .dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(input.commandIdPrefix),
      threadId: input.threadId,
      branch: input.newBranch,
      worktreePath: input.worktreePath,
      expectedBranch: input.oldBranch,
      expectedWorktreePath: input.worktreePath,
    })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Parent thread worktree branch update failed", {
          threadId: input.threadId,
          cause,
        }),
      ),
    );
  // Update parents first so children inherit names; reread each pass for newly updated descendants.
  const visited = new Set([input.threadId]);
  while (true) {
    const snapshot = yield* input.threads.getShellSnapshot({
      worktreePath: input.worktreePath,
    });
    const sharing = [...snapshot.threads, ...snapshot.archivedThreads].filter(
      (thread) => !visited.has(thread.id) && thread.branch === input.oldBranch,
    );
    if (sharing.length === 0) break;
    for (const thread of sharing) {
      visited.add(thread.id);
      yield* input.threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`${input.commandIdPrefix}:${thread.id}`),
          threadId: thread.id,
          branch: input.newBranch,
          expectedBranch: input.oldBranch,
          expectedWorktreePath: input.worktreePath,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Shared thread worktree branch update failed", {
              threadId: thread.id,
              cause,
            }),
          ),
        );
    }
  }
});
