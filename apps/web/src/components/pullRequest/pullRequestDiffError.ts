import { msg, select, mSource } from "gt-react";

import { describePullRequestReadFailure } from "@t3tools/client-runtime/pull-request-errors";
import type { MessageResolver } from "~/i18n/messages";
import type { ChangeRequestTermKind } from "./changeRequestTerm";

/** Diff failures currently include transport wrappers, so recognize the reason inside them. */
export function describePullRequestDiffError(
  error: string,
  providerName: string,
  term: ChangeRequestTermKind,
  resolve: MessageResolver = mSource,
) {
  const failure = describePullRequestReadFailure(error, providerName, resolve);
  if (failure) return failure;

  return {
    title: resolve(msg("Couldn't load the changes")),
    description: resolve(
      msg`The environment couldn't load this ${select(
        { term },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )}'s diff. Try again, or view the changes on ${{ providerName }}.`,
    ),
  };
}
