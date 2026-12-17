import {
  canCreateStackLayer,
  canPublishManagedStack,
  getStackRestackRequired,
  getStackPushLabel,
  getStackHasMissingReviews,
} from "@t3tools/client-runtime/state/vcs";
import type { GitStackStatusResult } from "@t3tools/contracts";
import type {
  GitRunStackedActionResult,
  GitStackedAction,
  PullRequestChangeBreakdown,
  ReviewDiffPreviewSource,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
  VcsStatusResult,
} from "@t3tools/contracts";
import { summarizeChangedFiles } from "@t3tools/shared/changedFileKind";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  threadPullRequestKeyOf,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import { mSource, msg, select } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { changeRequestTermKind } from "./pullRequest/changeRequestTerm";
import type { ChangeRequestTerminology } from "@t3tools/client-runtime/source-control-clients";
import {
  changeRequestTerminologyFor,
  type DefaultBranchActionDialogCopy,
  type DefaultBranchConfirmableAction,
  type GitActionIconName,
  type GitDialogAction,
  vcsActionLabelText,
} from "@t3tools/client-runtime/state/vcs";

export {
  requiresDefaultBranchConfirmation,
  type DefaultBranchConfirmableAction,
  type GitActionIconName,
} from "@t3tools/client-runtime/state/vcs";

export interface GitActionMenuItem {
  id: "branch" | "commit" | "push" | "pr";
  label: string;
  disabled: boolean;
  icon: GitActionIconName;
  kind: "open_dialog" | "run_action";
  action?: GitStackedAction;
  featureBranch?: boolean;
  dialogAction?: GitDialogAction;
}

export interface GitQuickAction {
  label: string;
  disabled: boolean;
  kind:
    | "run_action"
    | "run_pull"
    | "open_publish"
    | "create_branch"
    | "open_commit_dialog"
    | "open_push_dialog"
    | "show_hint";
  action?: GitStackedAction;
  hint?: string;
}

export interface GitActionProgressPresentation {
  readonly status: string;
  readonly output: string | null;
  readonly startedAtMs: number | null;
}

export interface GitActionResultToastTiming {
  readonly timeout: 0;
  readonly dismissAfterVisibleMs: number | null;
}

export const GIT_ACTION_SUCCESS_VISIBLE_MS = 10_000;

export function resolveGitActionResultToastTiming(
  type: "error" | "success",
): GitActionResultToastTiming {
  return {
    timeout: 0,
    dismissAfterVisibleMs: type === "success" ? GIT_ACTION_SUCCESS_VISIBLE_MS : null,
  };
}

export function canRewriteCommitMessages(gitStatus: VcsStatusResult | null): boolean {
  if (!gitStatus || gitStatus.refName === null) {
    return false;
  }
  return Math.max(gitStatus.aheadCount, gitStatus.aheadOfDefaultCount ?? 0) > 0;
}

export interface RegeneratePullRequestCandidate {
  readonly url: string;
  readonly number: number;
  readonly title: string;
  readonly repository: string;
  readonly headBranch: string | null;
  readonly baseBranch: string | null;
}

export function resolveRegeneratePullRequestCandidates(
  thread: {
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  } | null,
): ReadonlyArray<RegeneratePullRequestCandidate> {
  const candidates = new Map<string, RegeneratePullRequestCandidate>();
  for (const link of visibleThreadPullRequests(threadPullRequestsOf(thread ?? {}))) {
    if (link.snapshot !== null && link.snapshot.state !== "open") continue;
    const key = threadPullRequestKeyOf(link);
    if (candidates.has(key)) continue;
    candidates.set(key, {
      url: link.url,
      number: link.number,
      title: link.snapshot?.title ?? link.repository,
      repository: link.repository,
      headBranch: link.snapshot?.headBranch ?? null,
      baseBranch: link.snapshot?.baseBranch ?? null,
    });
  }
  return [...candidates.values()];
}

export function resolveGitActionProgressPresentation(
  input: {
    readonly isRunning: boolean;
    readonly operation: string | null;
    readonly currentLabel: string | null;
    readonly hookName?: string | null;
    readonly lastOutputLine: string | null;
    readonly phaseStartedAtMs: number | null;
    readonly hookStartedAtMs: number | null;
  },
  resolve: MessageResolver = mSource,
): GitActionProgressPresentation | null {
  if (!input.isRunning) return null;

  const currentLabel = input.currentLabel?.trim();
  const output = input.lastOutputLine?.trim();
  const isPull = input.operation === "pull";
  return {
    status:
      currentLabel && currentLabel !== "Running source control action"
        ? (vcsActionLabelText({ currentLabel, hookName: input.hookName ?? null }, resolve) ??
          currentLabel)
        : isPull
          ? resolve(msg("Pulling latest changes..."))
          : resolve(msg("Starting source control action...")),
    output: !isPull && output ? output : null,
    startedAtMs: isPull
      ? input.phaseStartedAtMs
      : (input.hookStartedAtMs ?? input.phaseStartedAtMs),
  };
}

export function formatGitActionElapsed(
  startedAtMs: number | null,
  nowMs: number,
  resolve: MessageResolver = mSource,
): string | null {
  if (startedAtMs === null) {
    return null;
  }

  const elapsedSeconds = Math.max(0, Math.floor((nowMs - startedAtMs) / 1_000));
  if (elapsedSeconds < 60) {
    return resolve(msg`${{ seconds: elapsedSeconds }}s`);
  }

  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  return resolve(msg`${{ minutes }}m ${{ seconds }}s`);
}

export function buildMenuItems(
  gitStatus: VcsStatusResult | null,
  isBusy: boolean,
  hasPrimaryRemote = true,
  stack?: GitStackStatusResult | null,
  createFeatureBranchOnMain = false,
  resolve: MessageResolver = mSource,
): GitActionMenuItem[] {
  if (!gitStatus) return [];
  isBusy ||= gitStatus.localStatusError !== undefined;
  const terminology = changeRequestTerminologyFor(gitStatus);

  const needsRestack = getStackRestackRequired(gitStatus, stack);
  const hasBranch = gitStatus.refName !== null;
  const needsFeatureBranch = !hasBranch || gitStatus.isDefaultRef;
  const branchBeforeCommitOrPush =
    !hasBranch || (gitStatus.isDefaultRef && createFeatureBranchOnMain);
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const missingReviews = getStackHasMissingReviews(gitStatus, stack);
  const hasOpenPr = gitStatus.pr?.state === "open";
  const isBehind = gitStatus.behindCount > 0;
  const hasDefaultBranchDelta =
    (gitStatus.isDefaultRef
      ? gitStatus.aheadCount
      : (gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount)) > 0;
  const hasFeatureChanges = hasChanges || hasDefaultBranchDelta || !hasBranch;
  const canPushWithoutUpstream = hasPrimaryRemote && !gitStatus.hasUpstream;
  const canCommit = !isBusy && hasChanges;
  const canPush =
    !isBusy &&
    hasPrimaryRemote &&
    (needsFeatureBranch
      ? hasFeatureChanges
      : gitStatus.aheadCount > 0 || hasChanges || needsRestack) &&
    (needsFeatureBranch ||
      (isBehind
        ? gitStatus.hasUpstream && (!hasChanges || gitStatus.aheadCount > 0)
        : gitStatus.hasUpstream || canPushWithoutUpstream));
  const canCreatePr =
    !isBusy &&
    (!hasOpenPr || missingReviews) &&
    (missingReviews || hasDefaultBranchDelta || hasChanges || !hasBranch) &&
    (needsFeatureBranch || !isBehind || canPublishManagedStack(gitStatus, stack)) &&
    (gitStatus.hasUpstream || canPushWithoutUpstream);

  const branchItems: GitActionMenuItem[] =
    needsFeatureBranch || canCreateStackLayer(gitStatus, stack)
      ? [
          {
            id: "branch",
            label: "Create feature branch",
            disabled: isBusy || !hasFeatureChanges,
            icon: "branch",
            kind: "run_action",
            action: "create_branch",
            featureBranch: true,
          },
        ]
      : [];
  const commitItems: GitActionMenuItem[] = [
    {
      id: "commit",
      label: resolve(msg({ context: "verb, git action" })`Commit`),
      disabled: !canCommit,
      icon: "commit",
      kind: "run_action",
      action: "commit",
      featureBranch: branchBeforeCommitOrPush,
    },
  ];

  if (!hasPrimaryRemote) {
    return [...branchItems, ...commitItems];
  }

  const pushItem: GitActionMenuItem = {
    id: "push",
    label: getStackPushLabel(
      gitStatus,
      stack,
      "commit_push",
      hasChanges
        ? resolve(msg("Commit & push"))
        : resolve(msg({ context: "verb, git action" })`Push`),
    ),
    action: "commit_push",
    featureBranch: branchBeforeCommitOrPush,
    disabled: !canPush,
    icon: "push",
    kind: "open_dialog",
    dialogAction: "push",
  };

  if (hasOpenPr && !missingReviews) {
    return [...branchItems, ...commitItems, pushItem];
  }

  return [
    ...branchItems,
    ...commitItems,
    pushItem,
    {
      id: "pr",
      label: getStackPushLabel(
        gitStatus,
        stack,
        "commit_push_pr",
        hasChanges
          ? resolve(msg`Commit, push & create ${{ shortLabel: terminology.shortLabel }}`)
          : missingReviews ||
              needsFeatureBranch ||
              !gitStatus.hasUpstream ||
              gitStatus.aheadCount > 0
            ? resolve(msg`Push & create ${{ shortLabel: terminology.shortLabel }}`)
            : resolve(msg`Create ${{ shortLabel: terminology.shortLabel }}`),
      ),
      action: "commit_push_pr",
      ...(needsFeatureBranch ? { featureBranch: true } : {}),
      disabled: !canCreatePr,
      icon: "pr",
      kind: "open_dialog",
      dialogAction: "create_pr",
    },
  ];
}

export function getMenuActionDisabledReason(
  {
    item,
    gitStatus,
    isBusy,
    hasPrimaryRemote,
  }: {
    item: GitActionMenuItem;
    gitStatus: VcsStatusResult | null;
    isBusy: boolean;
    hasPrimaryRemote: boolean;
  },
  resolve: MessageResolver = mSource,
): string | null {
  if (!item.disabled) return null;
  if (isBusy) return resolve(msg("Git action in progress."));
  if (!gitStatus) return resolve(msg("Git status is unavailable."));
  if (gitStatus.localStatusError) return gitStatus.localStatusError;

  const hasBranch = gitStatus.refName !== null;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const isAhead = gitStatus.aheadCount > 0;
  const isBehind = gitStatus.behindCount > 0;
  const terminology = changeRequestTerminologyFor(gitStatus);

  if (item.id === "commit") {
    if (!hasChanges) {
      return resolve(msg("Worktree is clean. Make changes before committing."));
    }
    return resolve(msg("Commit is currently unavailable."));
  }

  if (item.id === "push") {
    if (!hasBranch) {
      return resolve(msg("Detached HEAD: check out a branch before pushing."));
    }
    if (isBehind) {
      return resolve(msg("Branch is behind upstream. Pull/rebase before pushing."));
    }
    if (!gitStatus.hasUpstream && !hasPrimaryRemote) {
      return resolve(msg('Add an "origin" remote before pushing.'));
    }
    if (!isAhead) {
      return resolve(msg("No local commits to push."));
    }
    return resolve(msg("Push is currently unavailable."));
  }

  if (!hasBranch) {
    return resolve(
      msg`Detached HEAD: check out a branch before creating a ${select(
        { term: changeRequestTermKind(terminology) },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )}.`,
    );
  }
  if (!gitStatus.hasUpstream && !hasPrimaryRemote) {
    return resolve(
      msg`Add an "origin" remote before creating a ${select(
        { term: changeRequestTermKind(terminology) },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )}.`,
    );
  }
  if ((gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount) <= 0) {
    return resolve(
      msg`No local commits to include in a ${select(
        { term: changeRequestTermKind(terminology) },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )}.`,
    );
  }
  if (isBehind) {
    return resolve(
      msg`Branch is behind upstream. Pull/rebase before creating a ${select(
        { term: changeRequestTermKind(terminology) },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )}.`,
    );
  }
  return resolve(
    msg`Create ${select(
      { term: changeRequestTermKind(terminology) },
      {
        mr: "merge request",
        cr: "change request",
        other: "pull request",
      },
    )} is currently unavailable.`,
  );
}

export function hasUsableGitMenuContent(input: {
  readonly menuItems: readonly GitActionMenuItem[];
  readonly canWriteSourceControl: boolean;
  readonly canPublishRepository: boolean;
  readonly hasNotice: boolean;
}): boolean {
  return (
    input.canPublishRepository ||
    input.hasNotice ||
    (input.canWriteSourceControl && input.menuItems.some((item) => !item.disabled))
  );
}

export function resolveQuickAction(
  gitStatus: VcsStatusResult | null,
  isBusy: boolean,
  isDefaultRef = false,
  hasPrimaryRemote = true,
  stack?: GitStackStatusResult | null,
  resolve: MessageResolver = mSource,
): GitQuickAction {
  if (isBusy) {
    return {
      label: resolve(msg({ context: "verb, git action" })`Commit`),
      disabled: true,
      kind: "show_hint",
      hint: resolve(msg("Git action in progress.")),
    };
  }

  if (!gitStatus) {
    return {
      label: resolve(msg({ context: "verb, git action" })`Commit`),
      disabled: true,
      kind: "show_hint",
      hint: resolve(msg("Git status is unavailable.")),
    };
  }

  if (gitStatus.localStatusError) {
    return { label: "Commit", disabled: true, kind: "show_hint", hint: gitStatus.localStatusError };
  }

  const hasBranch = gitStatus.refName !== null;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const hasOpenPr = gitStatus.pr?.state === "open";
  const isAhead = gitStatus.aheadCount > 0 || getStackRestackRequired(gitStatus, stack);
  const hasDefaultBranchDelta = (gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount) > 0;
  const isBehind = gitStatus.behindCount > 0;
  const isDiverged = gitStatus.aheadCount > 0 && isBehind;
  const terminology = changeRequestTerminologyFor(gitStatus);
  const pushLabel = getStackPushLabel(gitStatus, stack, "push", "Push");
  const createPrLabel = getStackPushLabel(
    gitStatus,
    stack,
    "create_pr",
    `Push & create ${terminology.shortLabel}`,
  );

  if (!hasBranch) {
    return {
      label: resolve(msg("Create feature branch")),
      disabled: false,
      kind: "create_branch",
    };
  }

  if (
    getStackHasMissingReviews(gitStatus, stack) &&
    hasPrimaryRemote &&
    (!isBehind || canPublishManagedStack(gitStatus, stack))
  ) {
    return {
      label: getStackPushLabel(
        gitStatus,
        stack,
        hasChanges ? "commit_push_pr" : "create_pr",
        hasChanges ? `Commit, push & create ${terminology.shortLabel}` : createPrLabel,
      ),
      disabled: false,
      kind: "run_action",
      action: hasChanges ? "commit_push_pr" : "create_pr",
    };
  }

  if (hasChanges) {
    if (isDefaultRef) {
      return {
        label: resolve(msg({ context: "verb, git action" })`Commit`),
        disabled: false,
        kind: "open_commit_dialog",
      };
    }
    return {
      label: resolve(msg({ context: "verb, git action" })`Commit`),
      disabled: false,
      kind: "run_action",
      action: "commit",
    };
  }

  if (!gitStatus.hasUpstream) {
    if (!hasPrimaryRemote) {
      return {
        label: resolve(msg("Publish repository")),
        disabled: false,
        kind: "open_publish",
      };
    }
    if (!isAhead) {
      if (hasOpenPr) {
        return {
          label: resolve(msg({ context: "verb, git action" })`Commit`),
          disabled: true,
          kind: "show_hint",
          hint: resolve(msg("Branch is up to date. No action needed.")),
        };
      }
      return {
        label: pushLabel,
        disabled: true,
        kind: "show_hint",
        hint: resolve(msg("No local commits to push.")),
      };
    }
    if (hasOpenPr || isDefaultRef) {
      return {
        label: pushLabel,
        disabled: false,
        kind: "run_action",
        action: "push",
      };
    }
    return {
      label: createPrLabel,
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    };
  }

  if (isDiverged) {
    return {
      label: pushLabel,
      disabled: false,
      kind: "open_push_dialog",
    };
  }

  if (isBehind) {
    return {
      label: resolve(msg("Pull")),
      disabled: false,
      kind: "run_pull",
    };
  }

  if (isAhead) {
    if (hasOpenPr || isDefaultRef) {
      return {
        label: pushLabel,
        disabled: false,
        kind: "run_action",
        action: "push",
      };
    }
    return {
      label: createPrLabel,
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    };
  }

  if (hasOpenPr && gitStatus.hasUpstream) {
    return {
      label: resolve(msg({ context: "verb, git action" })`Commit`),
      disabled: true,
      kind: "show_hint",
      hint: resolve(msg("Branch is up to date. No action needed.")),
    };
  }

  if (hasDefaultBranchDelta && !isDefaultRef) {
    return {
      label: getStackPushLabel(
        gitStatus,
        stack,
        "create_pr",
        resolve(
          msg`Create ${select(
            { term: changeRequestTermKind(terminology) },
            {
              mr: "MR",
              cr: "change request",
              other: "PR",
            },
          )}`,
        ),
      ),
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    };
  }

  return {
    label: resolve(msg({ context: "verb, git action" })`Commit`),
    disabled: true,
    kind: "show_hint",
    hint: resolve(msg("Branch is up to date. No action needed.")),
  };
}

export function requiresForcePushConfirmation(gitStatus: VcsStatusResult | null): boolean {
  return (
    gitStatus !== null &&
    gitStatus.refName !== null &&
    gitStatus.hasUpstream &&
    gitStatus.aheadCount > 0 &&
    gitStatus.behindCount > 0
  );
}

export function resolveDefaultBranchActionDialogCopy(
  input: {
    action: DefaultBranchConfirmableAction;
    branchName: string;
    includesCommit: boolean;
    terminology: ChangeRequestTerminology;
  },
  resolve: MessageResolver = mSource,
): DefaultBranchActionDialogCopy {
  const branch = input.branchName;
  const term = changeRequestTermKind(input.terminology);

  if (input.action === "push" || input.action === "commit_push") {
    if (input.includesCommit) {
      return {
        title: resolve(msg("Commit & push to default ref?")),
        description: resolve(
          msg`This action will commit and push changes on "${{ branch }}". You can continue on this ref or create a feature ref and run the same action there.`,
        ),
        continueLabel: resolve(msg`Commit & push to ${{ branch }}`),
      };
    }
    return {
      title: resolve(msg("Push to default ref?")),
      description: resolve(
        msg`This action will push local commits on "${{ branch }}". You can continue on this ref or create a feature ref and run the same action there.`,
      ),
      continueLabel: resolve(msg`Push to ${{ branch }}`),
    };
  }

  if (input.includesCommit) {
    return {
      title: resolve(
        msg`Commit, push & create ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} from default ref?`,
      ),
      description: resolve(
        msg`This action will commit, push, and create a ${select(
          { term },
          {
            mr: "merge request",
            cr: "change request",
            other: "pull request",
          },
        )} on "${{ branch }}". You can continue on this ref or create a feature ref and run the same action there.`,
      ),
      continueLabel: resolve(
        msg`Commit, push & create ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })}`,
      ),
    };
  }
  return {
    title: resolve(
      msg`Push & create ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} from default ref?`,
    ),
    description: resolve(
      msg`This action will push local commits and create a ${select(
        { term },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )} on "${{ branch }}". You can continue on this ref or create a feature ref and run the same action there.`,
    ),
    continueLabel: resolve(
      msg`Push & create ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })}`,
    ),
  };
}

/** The server names a feature branch from the commit it makes, so the action must commit changes. */
export function resolveFeatureBranchUnavailableReason(
  input: {
    action: DefaultBranchConfirmableAction;
    branchName: string;
    hasWorkingTreeChanges: boolean;
    hasOutgoingCommits?: boolean;
  },
  resolve: MessageResolver = mSource,
): string | null {
  if (input.hasOutgoingCommits) return null;
  if (!input.hasWorkingTreeChanges) {
    return resolve(
      msg`There are no changes to commit, so a feature branch can't be named. Create a branch yourself or continue on ${{ branch: input.branchName }}.`,
    );
  }
  if (input.action === "push" || input.action === "create_pr") {
    return resolve(
      msg`This action doesn't commit your changes, so a feature branch can't be named. Create a branch yourself or continue on ${{ branch: input.branchName }}.`,
    );
  }
  return null;
}

export function resolveThreadBranchUpdate(
  result: GitRunStackedActionResult,
): { branch: string } | null {
  if (result.branch.status !== "created" || !result.branch.name) {
    return null;
  }

  return {
    branch: result.branch.name,
  };
}

export function resolveThreadBranchMetadataPatch(
  branch: string | null,
  expectedBranch: string | null,
): {
  branch: string | null;
  expectedBranch: string | null;
} {
  return { branch, expectedBranch };
}

export interface PendingThreadBranchSync {
  readonly threadId: string;
  readonly expectedBranch: string | null;
  readonly branch: string | null;
}

export function isDuplicatePendingThreadBranchSync(
  pending: PendingThreadBranchSync | null,
  input: PendingThreadBranchSync,
): boolean {
  return (
    pending !== null &&
    pending.threadId === input.threadId &&
    pending.expectedBranch === input.expectedBranch &&
    pending.branch === input.branch
  );
}

export function resolveLiveThreadBranchUpdate(input: {
  threadBranch: string | null;
  gitStatus: VcsStatusResult | null;
}): { branch: string | null } | null {
  if (!input.gitStatus) {
    return null;
  }

  if (input.gitStatus.refName === null && input.threadBranch !== null) {
    return null;
  }

  if (input.threadBranch === input.gitStatus.refName) {
    return null;
  }

  if (
    input.threadBranch !== null &&
    input.gitStatus.refName !== null &&
    !isTemporaryWorktreeBranch(input.threadBranch) &&
    isTemporaryWorktreeBranch(input.gitStatus.refName)
  ) {
    return null;
  }

  return {
    branch: input.gitStatus.refName,
  };
}

export type ChangesLineTotals = {
  readonly insertions: number;
  readonly deletions: number;
  /** Ref the counts compare against; `null` means they are uncommitted changes against HEAD. */
  readonly baseRef: string | null;
  /** `null` when the selected totals carry no per-file stats. */
  readonly breakdown: PullRequestChangeBreakdown;
};

// `branchChanges ?? workingTree` treats `{0,0}` as present, so a zero branch total hid a dirty
// working tree and the Changes row read +0 while Diff still showed the work.
// The Diff panel's branch comparison wins when it has file stats, so a remembered base or
// hidden whitespace reads the same in the row as in the panel.
export function resolveChangesTotals(
  status: VcsStatusResult | null | undefined,
  branchPreview?: ReviewDiffPreviewSource | null,
): ChangesLineTotals | null {
  if (branchPreview?.files) {
    let insertions = 0;
    let deletions = 0;
    for (const file of branchPreview.files) {
      insertions += file.additions;
      deletions += file.deletions;
    }
    return {
      insertions,
      deletions,
      baseRef: branchPreview.baseRef,
      breakdown: summarizeChangedFiles(branchPreview.files),
    };
  }
  if (!status) return null;
  const branch = status.branchChanges;
  const tree = { ...status.workingTree, baseRef: null };
  const selected =
    branch && (branch.insertions > 0 || branch.deletions > 0)
      ? branch
      : tree.insertions > 0 || tree.deletions > 0
        ? tree
        : (branch ?? tree);
  return {
    insertions: selected.insertions,
    deletions: selected.deletions,
    baseRef: selected.baseRef,
    breakdown:
      selected === tree && tree.filesOmitted !== true
        ? summarizeChangedFiles(
            tree.files.map((file) => ({
              path: file.path,
              additions: file.insertions,
              deletions: file.deletions,
            })),
          )
        : null,
  };
}
