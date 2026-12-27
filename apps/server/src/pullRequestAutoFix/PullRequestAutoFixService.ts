// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import type { PullRequestAutoFixState } from "@t3tools/contracts/threadPullRequest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  canAutoFix,
  cleanMatchingCheckout,
  decidePullRequestAutoFix,
} from "./pullRequestAutoFixDecision.ts";

export class PullRequestAutoFixService extends Context.Service<
  PullRequestAutoFixService,
  {
    readonly evaluate: (
      threadId: ThreadId,
      state: PullRequestAutoFixState,
      detail: PullRequestDetail,
      now: number,
    ) => Effect.Effect<PullRequestAutoFixState, ProjectionStore.ProjectionStoreV2Error>;
  }
>()("t3/pullRequestAutoFix/PullRequestAutoFixService") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const vcs = yield* VcsProcess.VcsProcess;
  const evaluate = Effect.fn("PullRequestAutoFixService.evaluate")(function* (
    threadId: ThreadId,
    state: PullRequestAutoFixState,
    detail: PullRequestDetail,
    now: number,
  ) {
    const shell = yield* projections.getThreadShell(threadId);
    const input = {
      state,
      checks: detail.checks,
      headSha: detail.headSha,
      busy: !canAutoFix(shell),
      now,
      completedAt: shell?.latestRunCompletedAt
        ? DateTime.toEpochMillis(shell.latestRunCompletedAt)
        : null,
    };
    const candidate = decidePullRequestAutoFix({ ...input, checkoutMatches: true });
    if (candidate === state || candidate.status !== "fixing") return candidate;
    if (
      !shell ||
      shell.projectId !== detail.projectId ||
      !detail.headSha ||
      (shell.branch && shell.branch !== detail.headBranch) ||
      (detail.headRepositoryNameWithOwner &&
        detail.headRepositoryNameWithOwner.toLowerCase() !== detail.repository.toLowerCase())
    )
      return state;
    const status = yield* vcs
      .run({
        command: "git",
        operation: "pullRequestAutoFix.status",
        cwd: shell.worktreePath ?? detail.workspaceRoot,
        args: [
          "--no-optional-locks",
          "status",
          "--porcelain=v2",
          "--branch",
          "--untracked-files=normal",
        ],
        timeoutMs: 10000,
        maxOutputBytes: 65536,
      })
      .pipe(Effect.orElseSucceed(() => null));
    return status &&
      !status.stdoutTruncated &&
      cleanMatchingCheckout(status.stdout, detail.headBranch, detail.headSha)
      ? candidate
      : state;
  });
  return PullRequestAutoFixService.of({ evaluate });
});
export const layer = Layer.effect(PullRequestAutoFixService, make);
