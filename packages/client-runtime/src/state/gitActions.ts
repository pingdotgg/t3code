import type {
  GitRunStackedActionInput,
  GitStackedAction,
  VcsStatusResult,
} from "@t3tools/contracts";
import { translateUi, type UiTranslator } from "@t3tools/shared/uiLocale";
import { type ChangeRequestTerminology, sourceControlClients } from "../sourceControlClients.ts";
import { mSource, msg, select, part } from "gt-i18n";
import type { M } from "gt-i18n";

export type GitActionIconName = "commit" | "push" | "pr";

export type GitDialogAction = "commit" | "push" | "create_pr";

export interface GitActionMenuItem {
  id: "commit" | "push" | "pr";
  label: string;
  disabled: boolean;
  icon: GitActionIconName;
  kind: "open_dialog" | "open_pr";
  dialogAction?: GitDialogAction;
}

export interface GitQuickAction {
  label: string;
  disabled: boolean;
  kind: "run_action" | "run_pull" | "open_pr" | "show_hint";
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
  "action" | "commitMessage" | "featureBranch" | "expectedBranch" | "filePaths"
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
  pullRequestsEnabled = true,
  resolve: M = mSource,
): GitActionMenuItem[] {
  if (!gitStatus) return [];
  const terminology = changeRequestTerminologyFor(gitStatus);

  const hasBranch = gitStatus.refName !== null;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const hasOpenPr = gitStatus.pr?.state === "open";
  const isBehind = gitStatus.behindCount > 0;
  const canPushWithoutUpstream = hasOriginRemote && !gitStatus.hasUpstream;
  const canCommit = !isBusy && hasChanges;
  const canPush =
    !isBusy &&
    hasBranch &&
    !hasChanges &&
    !isBehind &&
    gitStatus.aheadCount > 0 &&
    (gitStatus.hasUpstream || canPushWithoutUpstream);
  const canCreatePr =
    !isBusy &&
    hasBranch &&
    !hasOpenPr &&
    (gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount) > 0 &&
    !isBehind &&
    (gitStatus.hasUpstream || canPushWithoutUpstream);
  const canOpenPr = !isBusy && hasOpenPr;

  const items: GitActionMenuItem[] = [
    {
      id: "commit",
      label: resolve(msg({ context: "verb, git action" })`Commit`),
      disabled: !canCommit,
      icon: "commit",
      kind: "open_dialog",
      dialogAction: "commit",
    },
    {
      id: "push",
      label: resolve(msg({ context: "verb, git action" })`Push`),
      disabled: !canPush,
      icon: "push",
      kind: "open_dialog",
      dialogAction: "push",
    },
    hasOpenPr
      ? {
          id: "pr",
          label: resolve(msg`View ${{ shortLabel: terminology.shortLabel }}`),
          disabled: !canOpenPr,
          icon: "pr",
          kind: "open_pr",
        }
      : {
          id: "pr",
          label: resolve(msg`Create ${{ shortLabel: terminology.shortLabel }}`),
          disabled: !canCreatePr,
          icon: "pr",
          kind: "open_dialog",
          dialogAction: "create_pr",
        },
  ];
  return pullRequestsEnabled ? items : items.filter((item) => item.id !== "pr");
}

export function resolveQuickAction(
  gitStatus: VcsStatusResult | null,
  isBusy: boolean,
  isDefaultBranch = false,
  hasOriginRemote = true,
  pullRequestsEnabled = true,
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

  const hasBranch = gitStatus.refName !== null;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const hasOpenPr = pullRequestsEnabled && gitStatus.pr?.state === "open";
  const isAhead = gitStatus.aheadCount > 0;
  const hasDefaultBranchDelta = (gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount) > 0;
  const isBehind = gitStatus.behindCount > 0;
  const isDiverged = isAhead && isBehind;
  const terminology = changeRequestTerminologyFor(gitStatus);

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

  if (hasChanges) {
    if (isBehind || (!gitStatus.hasUpstream && !hasOriginRemote)) {
      return {
        label: resolve(msg({ context: "verb, git action" })`Commit`),
        disabled: false,
        kind: "run_action",
        action: "commit",
      };
    }
    if (hasOpenPr || isDefaultBranch || !pullRequestsEnabled) {
      return {
        label: resolve(msg("Commit & push")),
        disabled: false,
        kind: "run_action",
        action: "commit_push",
      };
    }
    return {
      label: resolve(msg`Commit, push & ${{ shortLabel: terminology.shortLabel }}`),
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
        label: resolve(msg({ context: "verb, git action" })`Push`),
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
        label: resolve(msg({ context: "verb, git action" })`Push`),
        disabled: true,
        kind: "show_hint",
        hint: resolve(msg("No local commits to push.")),
      };
    }
    if (hasOpenPr || isDefaultBranch || !pullRequestsEnabled) {
      return {
        label: resolve(msg({ context: "verb, git action" })`Push`),
        disabled: false,
        kind: "run_action",
        action: "push",
      };
    }
    return {
      label: resolve(msg`Push & create ${{ shortLabel: terminology.shortLabel }}`),
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    };
  }

  if (isDiverged) {
    return {
      label: resolve(msg("Sync branch")),
      disabled: true,
      kind: "show_hint",
      hint: resolve(msg("Branch has diverged from upstream. Rebase/merge first.")),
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
    if (hasOpenPr || isDefaultBranch || !pullRequestsEnabled) {
      return {
        label: resolve(msg({ context: "verb, git action" })`Push`),
        disabled: false,
        kind: "run_action",
        action: "push",
      };
    }
    return {
      label: resolve(msg`Push & create ${{ shortLabel: terminology.shortLabel }}`),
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
    if (hasChanges) {
      return resolve(msg("Commit or stash local changes before pushing."));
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
  if ((gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount) <= 0) {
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
  t: UiTranslator = translateUi.bind(null, "en"),
): DefaultBranchActionDialogCopy {
  const branch = input.branchName;
  const kind = t(input.terminology.shortLabel);
  const kindWithArticle = t(input.terminology.shortLabelWithArticle);

  if (input.action === "push" || input.action === "commit_push") {
    if (input.includesCommit) {
      return {
        title: t("Commit & push to default branch?"),
        description: t(
          'This action will commit and push changes on "{branch}". You can continue on this branch or create a feature branch and run the same action there.',
          { branch },
        ),
        continueLabel: t("Commit & push to {branch}", { branch }),
      };
    }
    return {
      title: t("Push to default branch?"),
      description: t(
        'This action will push local commits on "{branch}". You can continue on this branch or create a feature branch and run the same action there.',
        { branch },
      ),
      continueLabel: t("Push to {branch}", { branch }),
    };
  }

  if (input.includesCommit) {
    return {
      title: t("Commit, push & create {kind} from default branch?", { kind }),
      description: t(
        'This action will commit, push, and create {kind} on "{branch}". You can continue on this branch or create a feature branch and run the same action there.',
        { kind: kindWithArticle, branch },
      ),
      continueLabel: t("Commit, push & create {kind}", { kind }),
    };
  }
  return {
    title: t("Push & create {kind} from default branch?", { kind }),
    description: t(
      'This action will push local commits and create {kind} on "{branch}". You can continue on this branch or create a feature branch and run the same action there.',
      { kind: kindWithArticle, branch },
    ),
    continueLabel: t("Push & create {kind}", { kind }),
  };
}
