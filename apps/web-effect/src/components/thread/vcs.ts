import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type {
  GitStackedAction,
  ReviewDiffPreviewSource,
  VcsStatusResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

/** The Changes row: `baseRef` null means uncommitted changes against HEAD. */
export const VcsChanges = Schema.Struct({
  insertions: Schema.Number,
  deletions: Schema.Number,
  baseRef: Schema.NullOr(Schema.String),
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
  };
}

/** The branch diff's totals, from its per-file stats. */
export function branchPreviewChanges(
  branchPreview: Pick<ReviewDiffPreviewSource, "files" | "baseRef">,
): VcsChanges {
  let insertions = 0;
  let deletions = 0;
  for (const file of branchPreview.files ?? []) {
    insertions += file.additions;
    deletions += file.deletions;
  }
  return { insertions, deletions, baseRef: branchPreview.baseRef };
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
  readonly action: GitStackedAction | "pull" | null;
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
export function resolveQuickAction(status: VcsStatusResult | null, m: MFunctionType) {
  const commit = m(msg("Commit", { $context: "verb, git action" }));
  const push = m(msg("Push", { $context: "verb, git action" }));
  if (!status) return hint(commit, m(msg("Git status is unavailable.")), "commit");
  const term = termOf(status);
  const hasOpenPr = status.pr?.state === "open";
  const isAhead = status.aheadCount > 0;
  const isBehind = status.behindCount > 0;
  const hasDefaultBranchDelta = (status.aheadOfDefaultCount ?? status.aheadCount) > 0;
  const upToDate = m(msg("Branch is up to date. No action needed."));
  const pushAndPr = () =>
    run(
      m(
        msg("Push & create {term, select, mr {MR} cr {change request} other {PR}}", {
          term,
        }),
      ),
      "create_pr",
    );

  if (status.refName === null) {
    return hint(
      commit,
      m(
        msg(
          "Create and checkout a ref before pushing or opening a {term, select, mr {merge request} cr {change request} other {pull request}}.",
          { term },
        ),
      ),
      "commit",
    );
  }
  if (status.hasWorkingTreeChanges) {
    if (isBehind || (!status.hasUpstream && !status.hasPrimaryRemote)) return run(commit, "commit");
    if (hasOpenPr || status.isDefaultRef) return run(m(msg("Commit & push")), "commit_push");
    return run(
      m(
        msg("Commit, push & {term, select, mr {MR} cr {change request} other {PR}}", {
          term,
        }),
      ),
      "commit_push_pr",
    );
  }
  if (!status.hasUpstream) {
    if (!status.hasPrimaryRemote) {
      return {
        label: m(msg("Publish repository")),
        disabled: false,
        icon: "push",
        action: null,
        hint: null,
      } satisfies GitQuickAction;
    }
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
  if (isAhead) return hasOpenPr || status.isDefaultRef ? run(push, "push") : pushAndPr();
  if (hasOpenPr) return hint(commit, upToDate, "commit");
  if (hasDefaultBranchDelta && !status.isDefaultRef) {
    return run(
      m(msg("Create {term, select, mr {MR} cr {change request} other {PR}}", { term })),
      "create_pr",
    );
  }
  return hint(commit, upToDate, "commit");
}

export interface GitMenuItem {
  readonly value: "commit" | "push" | "create_pr";
  readonly label: string;
  readonly disabled: boolean;
}

/** apps/web GitActionsControl.logic `buildMenuItems`. */
export function gitMenuItems(
  status: VcsStatusResult | null,
  m: MFunctionType,
): ReadonlyArray<GitMenuItem> {
  if (!status) return [];
  const hasBranch = status.refName !== null;
  const hasOpenPr = status.pr?.state === "open";
  const isBehind = status.behindCount > 0;
  const reachesRemote = status.hasUpstream || status.hasPrimaryRemote;
  const commit: GitMenuItem = {
    value: "commit",
    label: m(msg("Commit", { $context: "verb, git action" })),
    disabled: !status.hasWorkingTreeChanges,
  };
  if (!status.hasPrimaryRemote) return [commit];
  const push: GitMenuItem = {
    value: "push",
    label: m(msg("Push", { $context: "verb, git action" })),
    disabled: !(hasBranch && !isBehind && status.aheadCount > 0 && reachesRemote),
  };
  if (hasOpenPr) return [commit, push];
  return [
    commit,
    push,
    {
      value: "create_pr",
      label: m(
        msg("Create {term, select, mr {MR} cr {change request} other {PR}}", {
          term: termOf(status),
        }),
      ),
      disabled: !(
        hasBranch &&
        (status.aheadOfDefaultCount ?? status.aheadCount) > 0 &&
        !isBehind &&
        reachesRemote
      ),
    },
  ];
}
