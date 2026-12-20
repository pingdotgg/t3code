import {
  allowedPullRequestMergeMethods,
  type PullRequestActionSubject,
} from "@t3tools/client-runtime/pull-request-actions";
import {
  sourceControlClients,
  type ChangeRequestTerminology,
} from "@t3tools/client-runtime/source-control-clients";
import type {
  PullRequestAction,
  PullRequestMergeMethod,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { m, type MessageResolver } from "../../i18n/messages";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import { PullRequestGlyph } from "./pullRequestGlyphs";

export const MERGE_METHODS = {
  squash: {
    title: msg("Squash and merge"),
    description: msg("Combine the commits into one commit."),
  },
  merge: {
    title: msg("Create a merge commit"),
    description: msg("Keep the commits and add a merge commit."),
  },
  rebase: {
    title: msg("Rebase and merge"),
    description: msg("Add the commits without a merge commit."),
  },
  "fast-forward": {
    title: msg("Fast-forward merge"),
    description: msg("Add the commits as they are. Needs the branch to contain the base."),
  },
} as const satisfies Record<PullRequestMergeMethod, { title: string; description: string }>;

/** Select key for a merge method in translated sentences; ICU keys cannot contain "-". */
export function mergeMethodKind(method: PullRequestMergeMethod | undefined) {
  return method === "fast-forward" ? "fastForward" : (method ?? "other");
}

export function pullRequestActionLabel(
  action: PullRequestAction,
  terminology: ChangeRequestTerminology,
  resolve: MessageResolver = m,
): string {
  const term = changeRequestTermKind(terminology);
  switch (action) {
    case "merge":
      return resolve(
        msg("Merge {term, select, mr {merge request} cr {change request} other {pull request}}", {
          term,
        }),
      );
    case "ready":
      return resolve(msg("Mark ready for review"));
    case "draft":
      return resolve(msg("Convert to draft"));
    case "close":
      return resolve(
        msg("Close {term, select, mr {merge request} cr {change request} other {pull request}}", {
          term,
        }),
      );
    case "reopen":
      return resolve(
        msg("Reopen {term, select, mr {merge request} cr {change request} other {pull request}}", {
          term,
        }),
      );
    case "update-branch":
      return resolve(msg("Update branch"));
    case "enable-auto-merge":
      return resolve(msg("Enable auto-merge"));
    case "disable-auto-merge":
      return resolve(msg("Disable auto-merge"));
    case "revert":
      return resolve(
        msg(
          "Create revert {term, select, mr {merge request} cr {change request} other {pull request}}",
          { term },
        ),
      );
    case "delete-branch":
      return resolve(msg("Delete branch"));
    case "approve-workflows":
      return resolve(msg("Approve workflows"));
  }
}

export const PR_ACTION_ICONS = {
  merge: PullRequestGlyph.merged,
  ready: "checkmark.circle",
  draft: "pencil",
  close: "xmark",
  reopen: "arrow.clockwise",
  "update-branch": "arrow.up.circle",
  "enable-auto-merge": "clock",
  "disable-auto-merge": "xmark",
  revert: "arrow.uturn.backward",
  "delete-branch": "trash",
  "approve-workflows": "checkmark",
} as const satisfies Record<PullRequestAction, AppSymbolName>;

export function resolveMergeMethod(
  pr: PullRequestActionSubject,
  selected: PullRequestMergeMethod | null,
  projectDefault: PullRequestMergeMethod | null,
  lastUsed: PullRequestMergeMethod | undefined,
) {
  const methods = allowedPullRequestMergeMethods(pr);
  return (
    [selected, projectDefault, lastUsed, "squash" as const].find(
      (method) => method != null && methods.includes(method),
    ) ?? methods[0]
  );
}

export function mergeUnavailableReason(
  pr: PullRequestActionSubject,
  connectionAllowsWrites: boolean,
  terminology: ChangeRequestTerminology,
  resolve: MessageResolver = m,
) {
  const term = changeRequestTermKind(terminology);
  if (pr.state === "merged")
    return resolve(
      msg(
        "This {term, select, mr {merge request} cr {change request} other {pull request}} has been merged.",
        { term },
      ),
    );
  if (pr.state === "closed")
    return resolve(
      msg(
        "Reopen this {term, select, mr {merge request} cr {change request} other {pull request}} before merging.",
        { term },
      ),
    );
  if (!connectionAllowsWrites) return resolve(msg("This environment connection is read-only."));
  if (!pr.capabilities.actions.includes("merge"))
    return resolve(msg("This provider does not support merging here."));
  if (!pr.viewerPermissions.actions.includes("merge"))
    return resolve(
      msg(
        "Your account cannot merge this {term, select, mr {merge request} cr {change request} other {pull request}}.",
        { term },
      ),
    );
  if (pr.isDraft) return resolve(msg("Mark this draft ready for review before merging."));
  if (pr.mergeability === "conflicting")
    return resolve(msg("Resolve the branch conflicts before merging."));
  if (pr.unresolvedThreadsBlockMerge) return resolve(msg("Resolve all threads before merging."));
  if (!allowedPullRequestMergeMethods(pr).length)
    return resolve(msg("This repository has no available merge methods."));
  return null;
}

export const openOnProviderLabel = (
  provider: SourceControlProviderKind,
  resolve: MessageResolver = m,
) => resolve(msg("Open on {provider}", { provider: sourceControlClients.get(provider).label }));
