import { threadKey } from "@t3tools/client-runtime/state/entities";
import { isBranchPullRequestLinkedElsewhere } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { M } from "gt-i18n";

import type { SidebarProject, SidebarThread } from "../sidebar/sidebarLogic.ts";
import { type PullRequestStatus, pullRequestStatusOf } from "../sidebar/sidebarPullRequestBadge.ts";
import { supportsLinksIn, type ConfigResults } from "../sidebar/sidebarRowLease.ts";

/** The folder git status is read in for a thread: its worktree, else its project's. */
const gitFolderOf = (thread: SidebarThread, projects: ReadonlyArray<SidebarProject>) =>
  thread.worktreePath ??
  projects.find(
    (project) =>
      project.ref.environmentId === thread.ref.environmentId &&
      project.ref.projectId === thread.projectId,
  )?.workspaceRoot ??
  null;

/**
 * apps/web's ThreadRowLeadingStatus git status read: a leased row without its own linked pull
 * request reads its folder's status, for the open pull request found for its branch.
 */
export function paletteGitStatusArgs(input: {
  readonly threads: ReadonlyArray<SidebarThread>;
  readonly leased: ReadonlySet<string>;
  readonly projects: ReadonlyArray<SidebarProject>;
}) {
  const byKey = new Map<string, { readonly environmentId: EnvironmentId; readonly cwd: string }>();
  for (const thread of input.threads) {
    if (!input.leased.has(threadKey(thread.ref))) continue;
    if (thread.pullRequest?.source === "linked") continue;
    if (thread.branch == null && thread.worktreePath == null) continue;
    const cwd = gitFolderOf(thread, input.projects);
    if (cwd === null) continue;
    byKey.set(`${thread.ref.environmentId}\u0000${cwd}`, {
      environmentId: thread.ref.environmentId,
      cwd,
    });
  }
  return [...byKey.values()];
}

/** Each palette thread row's pull request status, from the reads its lease holds. */
export function palettePullRequestStatuses(input: {
  readonly projects: ReadonlyArray<SidebarProject>;
  /** Every listed thread: a branch pull request another thread on the checkout linked is its. */
  readonly threads: ReadonlyArray<SidebarThread>;
  readonly configs: ConfigResults;
  readonly livePullRequestOf: (thread: SidebarThread) => PullRequestSummary | null;
  readonly gitStatuses: ReadonlyArray<{
    readonly args: { readonly environmentId: string; readonly cwd: string };
    readonly result: AsyncResult.AsyncResult<VcsStatusResult, unknown>;
  }>;
  readonly m: M;
}): (thread: SidebarThread) => PullRequestStatus | null {
  const supportsLinks = supportsLinksIn(input.configs);
  return (thread) => {
    const cwd = gitFolderOf(thread, input.projects);
    const read = input.gitStatuses.find(
      ({ args }) => args.environmentId === thread.ref.environmentId && args.cwd === cwd,
    )?.result;
    const gitStatus = read !== undefined && AsyncResult.isSuccess(read) ? read.value : null;
    const linkedElsewhere =
      gitStatus?.pr != null &&
      isBranchPullRequestLinkedElsewhere(
        input.threads,
        { ...thread, worktreePath: thread.worktreePath ?? null },
        gitStatus.pr,
      );
    return pullRequestStatusOf(thread, input.m, {
      supportsLinks: supportsLinks(thread.ref.environmentId),
      live: input.livePullRequestOf(thread),
      gitStatus: linkedElsewhere ? null : gitStatus,
    });
  };
}
