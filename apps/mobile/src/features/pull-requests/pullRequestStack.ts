import {
  pullRequestStackMergeLabel as sharedPullRequestStackMergeLabel,
  pullRequestStackMergeScope,
} from "@t3tools/client-runtime/pull-request-stack";
import type { ChangeRequestTerminology } from "@t3tools/client-runtime/source-control-clients";
import type { PullRequestStack } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";

export {
  pullRequestLayerParams,
  savedPullRequestStack,
  singlePullRequestMergeAllowed,
} from "@t3tools/client-runtime/pull-request-stack";

export function pullRequestStackMerge(
  stack: PullRequestStack,
  number: number,
  terminology: ChangeRequestTerminology,
  resolve: MessageResolver = m,
) {
  const term = changeRequestTermKind(terminology);
  const { blocker, ...scope } = pullRequestStackMergeScope(stack, number);
  const reason =
    blocker === "not-in-stack"
      ? resolve(
          msg(
            "This {term, select, mr {merge request} cr {change request} other {pull request}} is no longer in the stack. Refresh it.",
            { term },
          ),
        )
      : blocker === "no-open-layers"
        ? resolve(
            msg(
              "There are no open layers to merge through this {term, select, mr {merge request} cr {change request} other {pull request}}.",
              { term },
            ),
          )
        : blocker === "closed-layers"
          ? resolve(msg("Reopen the closed layers before merging this stack."))
          : blocker === "draft-layers"
            ? resolve(msg("Mark every layer being merged ready for review."))
            : blocker === "missing-revisions"
              ? resolve(msg("Refresh the stack to load its latest revisions before merging."))
              : null;
  return { ...scope, reason };
}

export function pullRequestStackMergeLabel(
  label: string,
  count: number,
  number: number,
  resolve: MessageResolver = m,
) {
  return sharedPullRequestStackMergeLabel(label, count, number, resolve);
}
