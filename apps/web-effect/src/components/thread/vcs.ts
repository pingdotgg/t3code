import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { PullRequestChangeBreakdown } from "@t3tools/contracts/pullRequest";
import { type GitStackedAction, type VcsStatusResult } from "@t3tools/contracts/git";
import { type ReviewDiffPreviewSource } from "@t3tools/contracts/review";
import { summarizeChangedFiles } from "@t3tools/shared/changedFileKind";
import * as Schema from "effect/Schema";
import { msg, select } from "gt-i18n";
import type { M } from "gt-i18n";

/** The Changes row: `baseRef` null means uncommitted changes against HEAD. */
export const VcsChanges = Schema.Struct({
  insertions: Schema.Number,
  deletions: Schema.Number,
  baseRef: Schema.NullOr(Schema.String),
  /** Lines by kind of file; null when the totals carry no per-file stats. */
  breakdown: PullRequestChangeBreakdown,
});
export type VcsChanges = typeof VcsChanges.Type;

/**
 * As apps/web GitActionsControl.logic `resolveChangesTotals`: the branch comparison the Diff
 * panel shows wins when it has file stats; otherwise a branch total with lines, then the
 * working tree's, so a zero branch total never hides a dirty tree.
 */
export function resolveChanges(
  status: Pick<VcsStatusResult, "branchChanges" | "workingTree">,
  branchChanges: VcsChanges | null,
): VcsChanges {
  if (branchChanges !== null) return branchChanges;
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

/** The branch diff's totals, from its per-file stats. */
export function branchPreviewChanges(
  branchPreview: Pick<ReviewDiffPreviewSource, "files" | "baseRef">,
): VcsChanges {
  let insertions = 0;
  let deletions = 0;
  const files = branchPreview.files ?? [];
  for (const file of files) {
    insertions += file.additions;
    deletions += file.deletions;
  }
  return {
    insertions,
    deletions,
    baseRef: branchPreview.baseRef,
    breakdown: summarizeChangedFiles(files),
  };
}

type Term = "mr" | "cr" | "pr";

function termOf(status: VcsStatusResult): Term {
  const singular = sourceControlClients.get(status.sourceControlProvider?.kind).changeRequest
    .singular;
  return singular === "merge request" ? "mr" : singular === "change request" ? "cr" : "pr";
}

export type GitQuickActionIcon = "commit" | "push" | "pull" | "source" | "info";

export interface GitQuickAction {
  readonly label: string;
  readonly disabled: boolean;
  readonly icon: GitQuickActionIcon;
  /** `publish` opens the publish-repository wizard instead of running git. */
  readonly action: GitStackedAction | "pull" | "publish" | null;
  readonly hint: string | null;
}

const hint = (label: string, text: string, icon: GitQuickActionIcon): GitQuickAction => ({
  label,
  disabled: true,
  icon,
  action: null,
  hint: text,
});

const run = (label: string, action: GitStackedAction | "pull"): GitQuickAction => ({
  label,
  disabled: false,
  icon:
    action === "commit"
      ? "commit"
      : action === "push" || action === "commit_push"
        ? "push"
        : action === "pull"
          ? "pull"
          : "source",
  action,
  hint: null,
});

/** apps/web GitActionsControl.logic `resolveQuickAction`, with the icon apps/web draws for it. */
export function resolveQuickAction(status: VcsStatusResult | null, m: M) {
  const commit = m(msg({ context: "verb, git action" })`Commit`);
  const push = m(msg({ context: "verb, git action" })`Push`);
  if (!status) return hint(commit, m(msg("Git status is unavailable.")), "commit");
  const term = termOf(status);
  const hasOpenPr = status.pr?.state === "open";
  const isAhead = status.aheadCount > 0;
  const isBehind = status.behindCount > 0;
  const hasDefaultBranchDelta = (status.aheadOfDefaultCount ?? status.aheadCount) > 0;
  const upToDate = m(msg("Branch is up to date. No action needed."));
  const pushAndPr = () =>
    run(
      m(msg`Push & create ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })}`),
      "create_pr",
    );

  if (status.refName === null) {
    return hint(
      commit,
      m(
        msg`Create and checkout a ref before pushing or opening a ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}.`,
      ),
      "commit",
    );
  }
  if (status.hasWorkingTreeChanges) {
    if (isBehind || !status.hasPrimaryRemote) return run(commit, "commit");
    if (hasOpenPr || status.isDefaultRef) return run(m(msg("Commit & push")), "commit_push");
    return run(
      m(msg`Commit, push & ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })}`),
      "commit_push_pr",
    );
  }
  // apps/web: an upstream alone cannot push or open a request without the primary remote.
  const publish = {
    label: m(msg("Publish repository")),
    disabled: false,
    icon: "push",
    action: "publish",
    hint: null,
  } satisfies GitQuickAction;
  if (!status.hasUpstream) {
    if (!status.hasPrimaryRemote) return publish;
    if (!isAhead) {
      return hasOpenPr
        ? hint(commit, upToDate, "commit")
        : hint(push, m(msg("No local commits to push.")), "push");
    }
    return hasOpenPr || status.isDefaultRef ? run(push, "push") : pushAndPr();
  }
  if (isAhead && isBehind) {
    return hint(
      m(msg("Sync ref")),
      m(msg("Branch has diverged from upstream. Rebase/merge first.")),
      "info",
    );
  }
  if (isBehind) return run(m(msg("Pull")), "pull");
  if (isAhead) {
    if (!status.hasPrimaryRemote) return publish;
    return hasOpenPr || status.isDefaultRef ? run(push, "push") : pushAndPr();
  }
  if (hasOpenPr) return hint(commit, upToDate, "commit");
  if (hasDefaultBranchDelta && !status.isDefaultRef) {
    if (!status.hasPrimaryRemote) return publish;
    return run(
      m(msg`Create ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })}`),
      "create_pr",
    );
  }
  return hint(commit, upToDate, "commit");
}

export interface GitMenuItem {
  readonly value: "commit" | "push" | "create_pr";
  readonly label: string;
  readonly disabled: boolean;
  /** apps/web getMenuActionDisabledReason: why a disabled item is off. */
  readonly reason: string | null;
}

/** apps/web GitActionsControl.logic `buildMenuItems`, each disabled item with its reason. */
export function gitMenuItems(status: VcsStatusResult | null, m: M): ReadonlyArray<GitMenuItem> {
  if (!status) return [];
  const hasBranch = status.refName !== null;
  const hasOpenPr = status.pr?.state === "open";
  const isBehind = status.behindCount > 0;
  const item = (value: GitMenuItem["value"], label: string, disabled: boolean): GitMenuItem => ({
    value,
    label,
    disabled,
    reason: disabled ? menuDisabledReason(value, status, m) : null,
  });
  const commit = item(
    "commit",
    m(msg({ context: "verb, git action" })`Commit`),
    !status.hasWorkingTreeChanges,
  );
  if (!status.hasPrimaryRemote) return [commit];
  const push = item(
    "push",
    m(msg({ context: "verb, git action" })`Push`),
    !(hasBranch && !isBehind && status.aheadCount > 0 && status.hasPrimaryRemote),
  );
  if (hasOpenPr) return [commit, push];
  return [
    commit,
    push,
    item(
      "create_pr",
      m(
        msg`Create ${select({ term: termOf(status) }, { mr: "MR", cr: "change request", other: "PR" })}`,
      ),
      !(
        hasBranch &&
        (status.aheadOfDefaultCount ?? status.aheadCount) > 0 &&
        !isBehind &&
        status.hasPrimaryRemote
      ),
    ),
  ];
}

/** apps/web GitActionsControl.logic `getMenuActionDisabledReason`. */
function menuDisabledReason(value: GitMenuItem["value"], status: VcsStatusResult, m: M): string {
  const hasBranch = status.refName !== null;
  const isBehind = status.behindCount > 0;
  const term = termOf(status);
  if (value === "commit") {
    return status.hasWorkingTreeChanges
      ? m(msg("Commit is currently unavailable."))
      : m(msg("Worktree is clean. Make changes before committing."));
  }
  if (value === "push") {
    if (!hasBranch) return m(msg("Detached HEAD: check out a branch before pushing."));
    if (isBehind) return m(msg("Branch is behind upstream. Pull/rebase before pushing."));
    if (!status.hasPrimaryRemote) return m(msg('Add an "origin" remote before pushing.'));
    if (status.aheadCount <= 0) return m(msg("No local commits to push."));
    return m(msg("Push is currently unavailable."));
  }
  if (!hasBranch) {
    return m(
      msg`Detached HEAD: check out a branch before creating a ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}.`,
    );
  }
  if (!status.hasPrimaryRemote) {
    return m(
      msg`Add an "origin" remote before creating a ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}.`,
    );
  }
  if ((status.aheadOfDefaultCount ?? status.aheadCount) <= 0) {
    return m(
      msg`No local commits to include in a ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}.`,
    );
  }
  if (isBehind) {
    return m(
      msg`Branch is behind upstream. Pull/rebase before creating a ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}.`,
    );
  }
  return m(
    msg`Create ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} is currently unavailable.`,
  );
}

/** apps/web's menu notices under the git items: a detached HEAD, or a clean branch behind upstream. */
export function gitMenuNotice(status: VcsStatusResult | null, m: M) {
  if (status === null) return null;
  if (status.refName === null) {
    return m(
      msg`Detached HEAD: create and check out a branch to enable push and ${select({ term: termOf(status) }, { mr: "merge request", cr: "change request", other: "pull request" })} actions.`,
    );
  }
  if (!status.hasWorkingTreeChanges && status.behindCount > 0 && status.aheadCount === 0) {
    return m(msg("Behind upstream. Pull/rebase first."));
  }
  return null;
}

/** The actions that ask before running on the default branch, as apps/web's dialog lists them. */
export type DefaultBranchAction = "push" | "create_pr" | "commit_push" | "commit_push_pr";

export const isDefaultBranchAction = (action: GitStackedAction): action is DefaultBranchAction =>
  action === "push" ||
  action === "create_pr" ||
  action === "commit_push" ||
  action === "commit_push_pr";

/** apps/web GitActionsControl.logic `resolveDefaultBranchActionDialogCopy`. */
export function defaultBranchDialogCopy(
  input: {
    readonly action: DefaultBranchAction;
    readonly branch: string;
    readonly includesCommit: boolean;
    readonly status: VcsStatusResult | null;
  },
  m: M,
) {
  const branch = input.branch;
  const term = input.status === null ? "pr" : termOf(input.status);
  if (input.action === "push" || input.action === "commit_push") {
    return input.includesCommit
      ? {
          title: m(msg("Commit & push to default ref?")),
          description: m(
            msg`This action will commit and push changes on "${{ branch }}". You can continue on this ref or create a feature ref and run the same action there.`,
          ),
          continueLabel: m(msg`Commit & push to ${{ branch }}`),
        }
      : {
          title: m(msg("Push to default ref?")),
          description: m(
            msg`This action will push local commits on "${{ branch }}". You can continue on this ref or create a feature ref and run the same action there.`,
          ),
          continueLabel: m(msg`Push to ${{ branch }}`),
        };
  }
  return input.includesCommit
    ? {
        title: m(
          msg`Commit, push & create ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} from default ref?`,
        ),
        description: m(
          msg`This action will commit, push, and create a ${select(
            { term },
            { mr: "merge request", cr: "change request", other: "pull request" },
          )} on "${{ branch }}". You can continue on this ref or create a feature ref and run the same action there.`,
        ),
        continueLabel: m(
          msg`Commit, push & create ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })}`,
        ),
      }
    : {
        title: m(
          msg`Push & create ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} from default ref?`,
        ),
        description: m(
          msg`This action will push local commits and create a ${select(
            { term },
            { mr: "merge request", cr: "change request", other: "pull request" },
          )} on "${{ branch }}". You can continue on this ref or create a feature ref and run the same action there.`,
        ),
        continueLabel: m(
          msg`Push & create ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })}`,
        ),
      };
}

/** apps/web `resolveFeatureBranchUnavailableReason`: the server names a feature branch from its commit. */
export function featureBranchUnavailableReason(
  input: {
    readonly action: DefaultBranchAction;
    readonly branch: string;
    readonly hasWorkingTreeChanges: boolean;
  },
  m: M,
) {
  if (!input.hasWorkingTreeChanges) {
    return m(
      msg`There are no changes to commit, so a feature branch can't be named. Create a branch yourself or continue on ${{ branch: input.branch }}.`,
    );
  }
  if (input.action === "push" || input.action === "create_pr") {
    return m(
      msg`This action doesn't commit your changes, so a feature branch can't be named. Create a branch yourself or continue on ${{ branch: input.branch }}.`,
    );
  }
  return null;
}

/** apps/web `formatGitActionElapsed`. */
export function formatGitActionElapsed(startedAtMs: number, nowMs: number, m: M) {
  const elapsed = Math.max(0, Math.floor((nowMs - startedAtMs) / 1_000));
  if (elapsed < 60) return m(msg`${{ seconds: elapsed }}s`);
  return m(msg`${{ minutes: Math.floor(elapsed / 60) }}m ${{ seconds: elapsed % 60 }}s`);
}

/** apps/web's inline success title for a created change request, by the host's term. */
export const createdChangeRequestTitle = (status: VcsStatusResult | null, m: M) =>
  m(
    msg`Created ${select({ term: status === null ? "pr" : termOf(status) }, { mr: "MR", cr: "change request", other: "PR" })}`,
  );
