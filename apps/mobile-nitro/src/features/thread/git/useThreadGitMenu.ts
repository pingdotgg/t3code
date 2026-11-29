import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveMergeBackTargetThreadId } from "@t3tools/client-runtime/state/thread-relationships";
import { resolveLatestMergeBackRun } from "@t3tools/client-runtime/state/thread-workflows";
import { resolveQuickAction } from "@t3tools/client-runtime/state/vcs";
import type {
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
  VcsStatusResult,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { useRef } from "react";
import type { StackNavigationProp } from "react-nitro-navigation";

import type { DetailRoutes } from "../../../routes.ts";
import { commandError } from "../../../state/forge.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import {
  environmentProjects,
  environmentThreadShells,
  threadEnvironment,
} from "../../../state/threads.ts";
import type { MenuItem } from "../../../ui/NavigationBar.tsx";
import { showAlert } from "../../../ui/uikit.ts";
import {
  openExistingPullRequest,
  pullThreadBranch,
  runThreadGitActionWithPrompt,
  useThreadGit,
} from "./threadGit.ts";

const plural = (count: number, one: string, other: string) =>
  `${count} ${count === 1 ? one : other}`;

/** apps/mobile's compactMenuBranchLabel: long branch names keep their start and end. */
export function compactBranchLabel(value: string, maxLength = 24): string {
  if (value.length <= maxLength) return value;
  const headLength = Math.ceil((maxLength - 1) / 2);
  const tailStart = value.length - Math.floor((maxLength - 1) / 2);
  const headEnd = splitsSurrogatePair(value, headLength) ? headLength - 1 : headLength;
  const tailFrom = splitsSurrogatePair(value, tailStart) ? tailStart + 1 : tailStart;
  return `${value.slice(0, headEnd)}…${value.slice(tailFrom)}`;
}

function compactStatus(status: VcsStatusResult | null): string {
  if (status === null) return "Checking status";
  if (!status.isRepo) return "Not a repo";
  const parts: string[] = [];
  if (status.hasWorkingTreeChanges) {
    parts.push(`${status.workingTree.files.length} changed`);
  } else if (status.aheadCount === 0 && status.behindCount === 0) {
    parts.push("Clean");
  }
  if (status.aheadCount > 0) parts.push(`${status.aheadCount} ahead`);
  if (status.behindCount > 0) parts.push(`${status.behindCount} behind`);
  if (status.pr?.state === "open") {
    const { shortLabel } = sourceControlClients.get(
      status.sourceControlProvider?.kind,
    ).changeRequest;
    parts.push(`${shortLabel} #${status.pr.number}`);
  }
  return parts.join(" · ");
}

/** apps/mobile's GitOverview status line: changes, ahead/behind and the open PR. */
export function statusSummary(status: VcsStatusResult | null): string {
  if (status === null) return "Loading branch status…";
  if (!status.isRepo) return "Not a git repository";
  const parts = [
    status.hasWorkingTreeChanges
      ? plural(status.workingTree.files.length, "file changed", "files changed")
      : "Clean",
  ];
  if (status.aheadCount > 0) parts.push(`${status.aheadCount} ahead`);
  if (status.behindCount > 0) parts.push(`${status.behindCount} behind`);
  if (status.pr?.state === "open") {
    const { shortLabel } = sourceControlClients.get(
      status.sourceControlProvider?.kind,
    ).changeRequest;
    parts.push(`${shortLabel} #${status.pr.number} open`);
  }
  return parts.join(" · ");
}

function quickActionIcon(kind: string, action: string | undefined): string {
  if (kind === "run_pull") return "arrow.down.circle";
  if (kind === "run_action" && action === "commit") return "checkmark.circle";
  if (kind === "run_action" && (action === "push" || action === "commit_push"))
    return "arrow.up.circle";
  return "arrow.up.right.circle";
}

/**
 * apps/mobile's thread git menu (useThreadGitMenuDefinition): branch and status, the quick
 * action, Review changes, Merge back for forks, and More for the git overview.
 */
export function useThreadGitMenu(input: {
  readonly threadRef: ScopedThreadRef;
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly navigation: StackNavigationProp<DetailRoutes>;
}): {
  readonly title: string;
  readonly items: ReadonlyArray<MenuItem>;
  readonly busy: string | null;
} {
  const { threadRef, projection, navigation } = input;
  const git = useThreadGit(threadRef);
  const { status, target, shell } = git;
  const project = useAtomValue(
    environmentProjects.projectAtom({
      environmentId: threadRef.environmentId,
      projectId: shell?.projectId ?? ("" as never),
    }),
  );
  const busy = git.operationLabel !== null;
  const isRepo = status?.isRepo ?? true;
  const tracksRepositories = (project?.trackedFolders?.length ?? 0) > 0;
  // A plain folder that tracks repositories has no branch of its own; its turns still have diffs.
  const repositoriesOnly = !isRepo && tracksRepositories;

  const quickAction = (() => {
    if (!isRepo) {
      return {
        label: "Git unavailable",
        disabled: true,
        kind: "show_hint" as const,
        hint: "This workspace is not a git repository.",
      };
    }
    const action = resolveQuickAction(
      status,
      busy,
      status?.isDefaultRef ?? false,
      status?.hasPrimaryRemote ?? false,
    );
    return !git.canWrite && (action.kind === "run_pull" || action.kind === "run_action")
      ? { ...action, disabled: true, hint: "This connection cannot change source control." }
      : action;
  })();

  const runQuickAction = () => {
    if (quickAction.disabled || target === null) return;
    if (quickAction.kind === "open_pr") openExistingPullRequest(navigation, target, status);
    else if (quickAction.kind === "run_pull") void pullThreadBranch(target);
    else if (quickAction.kind === "run_action" && quickAction.action)
      void runThreadGitActionWithPrompt(
        navigation,
        { target, status, canWrite: git.canWrite, canChangeBranch: git.canChangeBranch },
        { action: quickAction.action },
      );
  };

  const mergeBackTarget = resolveMergeBackTargetThreadId(projection);
  const mergeBackRun = projection === null ? null : resolveLatestMergeBackRun(projection);
  const mergingBack = useRef(false);
  const mergeBack = async () => {
    if (mergingBack.current || mergeBackTarget === null || mergeBackRun === null) return;
    mergingBack.current = true;
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.mergeBack,
      {
        environmentId: threadRef.environmentId,
        input: {
          sourceThreadId: threadRef.threadId,
          targetThreadId: mergeBackTarget,
          runId: mergeBackRun.id,
          creationSource: "mobile",
        },
      },
      { reportFailure: false },
    );
    mergingBack.current = false;
    const failure = commandError(result);
    if (failure !== null) {
      void showAlert("Couldn't merge back", failure);
      return;
    }
    const targetShell = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({
        environmentId: threadRef.environmentId,
        threadId: mergeBackTarget,
      }),
    );
    navigation.replace("Thread", {
      environmentId: threadRef.environmentId,
      threadId: mergeBackTarget,
      title: targetShell?.title ?? "Thread",
      subtitle: project?.title ?? "",
    });
  };

  const branchLabel = status?.refName ?? shell?.branch ?? "Detached HEAD";
  const items: MenuItem[] = [
    ...(repositoriesOnly
      ? // A worktree thread of such a folder still has a branch: its repositories are on it.
        shell?.branch == null
        ? []
        : [
            {
              id: "git-status",
              title: compactBranchLabel(shell.branch),
              icon: "point.topleft.down.curvedto.point.bottomright.up",
              disabled: true,
              subtitle: "Repository worktrees",
              onPress: () => {},
            },
          ]
      : [
          {
            id: "git-status",
            title: compactBranchLabel(branchLabel),
            icon: "point.topleft.down.curvedto.point.bottomright.up",
            disabled: true,
            subtitle: compactStatus(status),
            onPress: () => {},
          },
          {
            id: "git-quick-action",
            title: quickAction.label,
            icon: quickActionIcon(quickAction.kind, quickAction.action),
            disabled: quickAction.disabled,
            ...(quickAction.disabled
              ? { subtitle: quickAction.hint ?? "This action is unavailable." }
              : {}),
            onPress: runQuickAction,
          },
        ]),
    {
      id: "git-review",
      title: "Review changes",
      icon: "text.bubble",
      disabled: !(isRepo || repositoriesOnly),
      subtitle: repositoriesOnly ? "Turn diffs" : "Turn diffs and worktree changes",
      onPress: () => navigation.push("ThreadReview", threadRef),
    },
    ...(mergeBackTarget !== null && mergeBackRun !== null
      ? [
          {
            id: "git-merge-back",
            title: "Merge back to source",
            icon: "arrow.triangle.merge",
            subtitle: "Bring this thread's latest turn into its source",
            onPress: () => void mergeBack(),
          },
        ]
      : []),
    {
      id: "git-more",
      title: "More",
      icon: "ellipsis",
      subtitle: repositoriesOnly
        ? "Repositories"
        : tracksRepositories
          ? "Commit, branches, repositories"
          : "Commit, files, branches",
      onPress: () => navigation.push("GitOverview", threadRef),
    },
  ];
  return { title: "Git controls", items, busy: git.operationLabel };
}
