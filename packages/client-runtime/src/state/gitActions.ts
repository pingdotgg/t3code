import type {
  GitRunStackedActionInput,
  GitStackedAction,
  GitStackStatusResult,
  VcsStatusResult,
} from "@t3tools/contracts";
import { type ChangeRequestTerminology, sourceControlClients } from "../sourceControlClients.ts";
import { mSource, msg, select, part } from "gt-i18n";
import type { M } from "gt-i18n";

export function getForcePushBranches(
  gitStatus: VcsStatusResult | null,
  stack: GitStackStatusResult | null | undefined,
) {
  const current = stack?.layers.findIndex((layer) => layer.branch === gitStatus?.refName) ?? -1;
  const branches = (stack?.layers.slice(0, current + 1) ?? []).flatMap((layer) => {
    const upstream =
      layer.upstream ??
      (layer.branch === gitStatus?.refName && gitStatus.hasUpstream ? gitStatus : undefined);
    return layer.headSha !== null && upstream && upstream.aheadCount > 0 && upstream.behindCount > 0
      ? [
          {
            branch: layer.branch,
            aheadCount: upstream.aheadCount,
            behindCount: upstream.behindCount,
          },
        ]
      : [];
  });
  if (current < 0 && gitStatus?.refName && requiresForcePushConfirmation(gitStatus)) {
    branches.push({
      branch: gitStatus.refName,
      aheadCount: gitStatus.aheadCount,
      behindCount: gitStatus.behindCount,
    });
  }
  return branches;
}

export function forcePushConfirmationMessage(
  gitStatus: VcsStatusResult | null,
  stack: GitStackStatusResult | null | undefined,
  m: M = mSource,
): string {
  const branches = getForcePushBranches(gitStatus, stack);
  return [
    ...branches.map(({ branch, aheadCount, behindCount }) =>
      m(msg`${{ branch }}: ${{ aheadCount }} local, ${{ behindCount }} upstream`),
    ),
    m(
      msg(
        "Force pushing rewrites remote history for these branches. The lease prevents the push if a remote branch changed since this environment last fetched it.",
      ),
    ),
  ].join("\n\n");
}

export function getStackBranchSwitchDisabledReason({
  layer,
  hasWorkingTreeChanges,
  canSwitch,
  busy,
  paused,
}: {
  readonly layer: GitStackStatusResult["layers"][number];
  readonly hasWorkingTreeChanges: boolean | null;
  readonly canSwitch: boolean;
  readonly busy: boolean;
  readonly paused: boolean;
}): string | null {
  if (layer.current) return "Current branch";
  if (layer.headSha === null)
    return "This branch no longer exists locally. Update the stack or remove it in Edit layers.";
  if (!canSwitch) return "This connection cannot change the thread's branch.";
  if (busy) return "Wait for the current Git action to finish.";
  if (paused) return "Continue or abort the paused stack update before switching branches.";
  if (layer.worktreePath) return `Branch is checked out in another worktree: ${layer.worktreePath}`;
  if (hasWorkingTreeChanges === null) return "Checking the checkout for uncommitted changes…";
  if (hasWorkingTreeChanges) return "Commit or stash your changes before switching branches.";
  return null;
}

export function canCreateStackLayer(
  gitStatus: VcsStatusResult | null,
  stack: GitStackStatusResult | null | undefined,
): boolean {
  return !!(
    gitStatus?.refName &&
    !gitStatus.isDefaultRef &&
    gitStatus.hasWorkingTreeChanges &&
    stack &&
    !stack.operation &&
    stack.layers.at(-1)?.branch === gitStatus.refName
  );
}

export function canPublishManagedStack(
  gitStatus: VcsStatusResult | null,
  stack: GitStackStatusResult | null | undefined,
): boolean {
  return !!(
    gitStatus?.refName &&
    !gitStatus.isDefaultRef &&
    stack?.managed &&
    !stack.operation &&
    stack.layers.length > 1 &&
    stack.layers.some((layer) => layer.branch === gitStatus.refName)
  );
}

export function getStackRestackRequired(
  gitStatus: VcsStatusResult | null,
  stack: GitStackStatusResult | null | undefined,
): boolean {
  if (!gitStatus || gitStatus.isDefaultRef || !stack || stack.layers.length < 2) return false;
  const current = stack.layers.findIndex((layer) => layer.branch === gitStatus.refName);
  if (current < 0) return false;
  return (
    stack.layers.slice(1).some((layer) => layer.needsRestack) ||
    (gitStatus.hasWorkingTreeChanges && current < stack.layers.length - 1)
  );
}

export function getStackHasMissingReviews(
  gitStatus: VcsStatusResult | null,
  stack: GitStackStatusResult | null | undefined,
): boolean {
  if (!gitStatus || !stack || stack.layers.length < 2 || gitStatus.isDefaultRef) return false;
  const current = stack.layers.findIndex((layer) => layer.branch === gitStatus.refName);
  return (
    current >= 0 &&
    stack.layers.slice(0, current + 1).some((layer) => {
      const state = (layer.current ? (gitStatus.pr ?? layer.pullRequest) : layer.pullRequest)
        ?.state;
      return state !== "open" && (layer.current || state !== "merged");
    })
  );
}

export function getStackPushLabel(
  gitStatus: VcsStatusResult | null,
  stack: GitStackStatusResult | null | undefined,
  action: GitStackedAction,
  fallback: string,
): string {
  if (!getStackRestackRequired(gitStatus, stack)) return fallback;
  const commit = gitStatus?.hasWorkingTreeChanges ? "Commit, " : "";
  if (action === "create_pr" || action === "commit_push_pr")
    return `${commit}${commit ? "restack" : "Restack"}, push & create ${changeRequestTerminologyFor(gitStatus).shortLabel}`;
  if (action === "push" || action === "commit_push")
    return `${commit}${commit ? "restack" : "Restack"} & push`;
  return fallback;
}

export type GitActionIconName = "branch" | "commit" | "push" | "pr";

export type GitDialogAction = "create_branch" | "commit" | "push" | "create_pr";

export interface GitActionMenuItem {
  id: "branch" | "commit" | "push" | "pr";
  label: string;
  disabled: boolean;
  icon: GitActionIconName;
  kind: "open_dialog" | "open_pr";
  dialogAction?: GitDialogAction;
  action?: GitStackedAction;
  featureBranch?: boolean;
}

export interface GitQuickAction {
  label: string;
  disabled: boolean;
  kind: "run_action" | "run_pull" | "open_pr" | "open_push_dialog" | "show_hint";
  action?: GitStackedAction;
  hint?: string;
}

export interface DefaultBranchActionDialogCopy {
  title: string;
  description: string;
  continueLabel: string;
}

export type DefaultBranchConfirmableAction =
  | "push"
  | "create_pr"
  | "commit_push"
  | "commit_push_pr";

export type GitActionRequestInput = Pick<
  GitRunStackedActionInput,
  | "action"
  | "forceWithLease"
  | "commitMessage"
  | "instructions"
  | "splitCommits"
  | "featureBranch"
  | "filePaths"
>;

export function changeRequestTerminologyFor(
  gitStatus: VcsStatusResult | null,
): ChangeRequestTerminology {
  return sourceControlClients.get(gitStatus?.sourceControlProvider?.kind).changeRequest;
}

export function buildMenuItems(
  gitStatus: VcsStatusResult | null,
  isBusy: boolean,
  hasOriginRemote = true,
  stack?: GitStackStatusResult | null,
  createFeatureBranchOnMain = false,
  resolve: M = mSource,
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
  const canPushWithoutUpstream = hasOriginRemote && !gitStatus.hasUpstream;
  const canCommit = !isBusy && hasChanges;
  const canPush =
    !isBusy &&
    hasOriginRemote &&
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
  const canOpenPr = !isBusy && hasOpenPr;

  const branchItems: GitActionMenuItem[] =
    needsFeatureBranch || canCreateStackLayer(gitStatus, stack)
      ? [
          {
            id: "branch",
            label: "Create feature branch",
            disabled: isBusy || !hasFeatureChanges,
            icon: "branch",
            kind: "open_dialog",
            dialogAction: "create_branch",
            action: "create_branch",
            featureBranch: true,
          },
        ]
      : [];
  return [
    ...branchItems,
    {
      id: "commit",
      label: resolve(msg({ context: "verb, git action" })`Commit`),
      disabled: !canCommit,
      icon: "commit",
      kind: "open_dialog",
      dialogAction: "commit",
      featureBranch: branchBeforeCommitOrPush,
    },
    {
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
    },
    hasOpenPr && !missingReviews
      ? {
          id: "pr",
          label: resolve(msg`View ${{ shortLabel: terminology.shortLabel }}`),
          disabled: !canOpenPr,
          icon: "pr",
          kind: "open_pr",
        }
      : {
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

export function resolveQuickAction(
  gitStatus: VcsStatusResult | null,
  isBusy: boolean,
  isDefaultBranch = false,
  hasOriginRemote = true,
  stack?: GitStackStatusResult | null,
  resolve: M = mSource,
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
      label: resolve(msg({ context: "verb, git action" })`Commit`),
      disabled: true,
      kind: "show_hint",
      hint: resolve(
        msg`${select(
          { kind: changeRequestKind(terminology) },
          {
            pr: "Create and checkout a branch before pushing or opening a PR.",
            mr: "Create and checkout a branch before pushing or opening an MR.",
            generic: "Create and checkout a branch before pushing or opening a change request.",
            other: part`Create and checkout a branch before pushing or opening ${{ changeRequest: terminology.shortLabelWithArticle }}.`,
          },
        )}`,
      ),
    };
  }

  if (
    getStackHasMissingReviews(gitStatus, stack) &&
    hasOriginRemote &&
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
    if (isBehind || (!gitStatus.hasUpstream && !hasOriginRemote)) {
      return {
        label: resolve(msg({ context: "verb, git action" })`Commit`),
        disabled: false,
        kind: "run_action",
        action: "commit",
      };
    }
    if (hasOpenPr || isDefaultBranch) {
      return {
        label: getStackPushLabel(gitStatus, stack, "commit_push", resolve(msg("Commit & push"))),
        disabled: false,
        kind: "run_action",
        action: "commit_push",
      };
    }
    return {
      label: getStackPushLabel(
        gitStatus,
        stack,
        "commit_push_pr",
        resolve(msg`Commit, push & ${{ shortLabel: terminology.shortLabel }}`),
      ),
      disabled: false,
      kind: "run_action",
      action: "commit_push_pr",
    };
  }

  if (!gitStatus.hasUpstream) {
    if (!hasOriginRemote) {
      if (hasOpenPr && !isAhead) {
        return {
          label: resolve(msg`View ${{ shortLabel: terminology.shortLabel }}`),
          disabled: false,
          kind: "open_pr",
        };
      }
      return {
        label: pushLabel,
        disabled: true,
        kind: "show_hint",
        hint: resolve(
          msg`${select(
            { kind: changeRequestKind(terminology) },
            {
              pr: 'Add an "origin" remote before pushing or creating a PR.',
              mr: 'Add an "origin" remote before pushing or creating an MR.',
              generic: 'Add an "origin" remote before pushing or creating a change request.',
              other: part`Add an "origin" remote before pushing or creating ${{ changeRequest: terminology.shortLabelWithArticle }}.`,
            },
          )}`,
        ),
      };
    }
    if (!isAhead) {
      if (hasOpenPr) {
        return {
          label: resolve(msg`View ${{ shortLabel: terminology.shortLabel }}`),
          disabled: false,
          kind: "open_pr",
        };
      }
      return {
        label: pushLabel,
        disabled: true,
        kind: "show_hint",
        hint: resolve(msg("No local commits to push.")),
      };
    }
    if (hasOpenPr || isDefaultBranch) {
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
      label: resolve(msg({ context: "verb, git action" })`Pull`),
      disabled: false,
      kind: "run_pull",
    };
  }

  if (isAhead) {
    if (hasOpenPr || isDefaultBranch) {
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
      label: resolve(msg`View ${{ shortLabel: terminology.shortLabel }}`),
      disabled: false,
      kind: "open_pr",
    };
  }

  if (hasDefaultBranchDelta && !isDefaultBranch) {
    return {
      label: resolve(msg`Create ${{ shortLabel: terminology.shortLabel }}`),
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

export function getGitActionDisabledReason(
  input: {
    item: GitActionMenuItem;
    gitStatus: VcsStatusResult | null;
    isBusy: boolean;
    hasOriginRemote: boolean;
  },
  resolve: M = mSource,
): string | null {
  const { item, gitStatus, isBusy, hasOriginRemote } = input;
  if (!item.disabled) return null;
  if (isBusy) return resolve(msg("Git action in progress."));
  if (!gitStatus) return resolve(msg("Git status is unavailable."));
  if (gitStatus.localStatusError) return gitStatus.localStatusError;

  const hasBranch = gitStatus.refName !== null;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const hasOpenPr = gitStatus.pr?.state === "open";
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
      return resolve(msg("Detached HEAD: checkout a branch before pushing."));
    }
    if (isBehind) {
      return resolve(msg("Branch is behind upstream. Pull/rebase before pushing."));
    }
    if (!gitStatus.hasUpstream && !hasOriginRemote) {
      return resolve(msg('Add an "origin" remote before pushing.'));
    }
    if (!isAhead) {
      return resolve(msg("No local commits to push."));
    }
    return resolve(msg("Push is currently unavailable."));
  }

  if (hasOpenPr) {
    return resolve(msg`View ${{ shortLabel: terminology.shortLabel }} is currently unavailable.`);
  }
  if (!hasBranch) {
    return resolve(
      msg`${select(
        { kind: changeRequestKind(terminology) },
        {
          pr: "Detached HEAD: checkout a branch before creating a PR.",
          mr: "Detached HEAD: checkout a branch before creating an MR.",
          generic: "Detached HEAD: checkout a branch before creating a change request.",
          other: part`Detached HEAD: checkout a branch before creating ${{ changeRequest: terminology.shortLabelWithArticle }}.`,
        },
      )}`,
    );
  }
  if (!gitStatus.hasUpstream && !hasOriginRemote) {
    return resolve(
      msg`${select(
        { kind: changeRequestKind(terminology) },
        {
          pr: 'Add an "origin" remote before creating a PR.',
          mr: 'Add an "origin" remote before creating an MR.',
          generic: 'Add an "origin" remote before creating a change request.',
          other: part`Add an "origin" remote before creating ${{ changeRequest: terminology.shortLabelWithArticle }}.`,
        },
      )}`,
    );
  }
  if (!hasChanges && (gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount) <= 0) {
    return resolve(
      msg`${select(
        { kind: changeRequestKind(terminology) },
        {
          pr: "No local commits to include in a PR.",
          mr: "No local commits to include in an MR.",
          generic: "No local commits to include in a change request.",
          other: part`No local commits to include in ${{ changeRequest: terminology.shortLabelWithArticle }}.`,
        },
      )}`,
    );
  }
  if (isBehind) {
    return resolve(
      msg`${select(
        { kind: changeRequestKind(terminology) },
        {
          pr: "Branch is behind upstream. Pull/rebase before creating a PR.",
          mr: "Branch is behind upstream. Pull/rebase before creating an MR.",
          generic: "Branch is behind upstream. Pull/rebase before creating a change request.",
          other: part`Branch is behind upstream. Pull/rebase before creating ${{ changeRequest: terminology.shortLabelWithArticle }}.`,
        },
      )}`,
    );
  }
  return resolve(msg`Create ${{ shortLabel: terminology.shortLabel }} is currently unavailable.`);
}

/** Picks the whole sentence for the provider's term; English keeps `shortLabelWithArticle`. */
function changeRequestKind(
  terminology: ChangeRequestTerminology,
): "pr" | "mr" | "generic" | "other" {
  switch (terminology.shortLabelWithArticle) {
    case "a PR":
      return "pr";
    case "an MR":
      return "mr";
    case "a change request":
      return "generic";
    default:
      return "other";
  }
}

export function requiresDefaultBranchConfirmation(
  action: GitStackedAction,
  isDefaultBranch: boolean,
): boolean {
  if (!isDefaultBranch) return false;
  return (
    action === "push" ||
    action === "create_pr" ||
    action === "commit_push" ||
    action === "commit_push_pr"
  );
}

export function resolveDefaultBranchActionDialogCopy(
  input: {
    action: DefaultBranchConfirmableAction;
    branchName: string;
    includesCommit: boolean;
    terminology: ChangeRequestTerminology;
  },
  resolve: M = mSource,
): DefaultBranchActionDialogCopy {
  const branchLabel = input.branchName;
  const { shortLabel, shortLabelWithArticle } = input.terminology;

  if (input.action === "push" || input.action === "commit_push") {
    if (input.includesCommit) {
      return {
        title: resolve(msg("Commit & push to default branch?")),
        description: resolve(
          msg`This action will commit and push changes on "${{ branch: branchLabel }}". You can continue on this branch or create a feature branch and run the same action there.`,
        ),
        continueLabel: resolve(msg`Commit & push to ${{ branch: branchLabel }}`),
      };
    }
    return {
      title: resolve(msg("Push to default branch?")),
      description: resolve(
        msg`This action will push local commits on "${{ branch: branchLabel }}". You can continue on this branch or create a feature branch and run the same action there.`,
      ),
      continueLabel: resolve(msg`Push to ${{ branch: branchLabel }}`),
    };
  }

  if (input.includesCommit) {
    return {
      title: resolve(msg`Commit, push & create ${{ shortLabel }} from default branch?`),
      description: resolve(
        msg`${select(
          { kind: changeRequestKind(input.terminology) },
          {
            pr: part`This action will commit, push, and create a PR on "${{ branch: branchLabel }}". You can continue on this branch or create a feature branch and run the same action there.`,
            mr: part`This action will commit, push, and create an MR on "${{ branch: branchLabel }}". You can continue on this branch or create a feature branch and run the same action there.`,
            generic: part`This action will commit, push, and create a change request on "${{ branch: branchLabel }}". You can continue on this branch or create a feature branch and run the same action there.`,
            other: part`This action will commit, push, and create ${{ changeRequest: shortLabelWithArticle }} on "${{ branch: branchLabel }}". You can continue on this branch or create a feature branch and run the same action there.`,
          },
        )}`,
      ),
      continueLabel: resolve(msg`Commit, push & create ${{ shortLabel }}`),
    };
  }
  return {
    title: resolve(msg`Push & create ${{ shortLabel }} from default branch?`),
    description: resolve(
      msg`${select(
        { kind: changeRequestKind(input.terminology) },
        {
          pr: part`This action will push local commits and create a PR on "${{ branch: branchLabel }}". You can continue on this branch or create a feature branch and run the same action there.`,
          mr: part`This action will push local commits and create an MR on "${{ branch: branchLabel }}". You can continue on this branch or create a feature branch and run the same action there.`,
          generic: part`This action will push local commits and create a change request on "${{ branch: branchLabel }}". You can continue on this branch or create a feature branch and run the same action there.`,
          other: part`This action will push local commits and create ${{ changeRequest: shortLabelWithArticle }} on "${{ branch: branchLabel }}". You can continue on this branch or create a feature branch and run the same action there.`,
        },
      )}`,
    ),
    continueLabel: resolve(msg`Push & create ${{ shortLabel }}`),
  };
}
