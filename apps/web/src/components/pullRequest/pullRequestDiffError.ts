import { mSource, msg, select } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

import type { ChangeRequestTermKind } from "./changeRequestTerm";

/** Diff failures currently include transport wrappers, so recognize the reason inside them. */
export function describePullRequestDiffError(
  error: string,
  providerName: string,
  term: ChangeRequestTermKind,
  resolve: MessageResolver = mSource,
) {
  if (/\brate limit\b|\brate[-_]limited\b|\btoo many requests\b/i.test(error)) {
    return {
      title: resolve(msg`${{ providerName }} rate limit reached`),
      description: resolve(
        msg`${{ providerName }} is temporarily limiting requests, so this diff couldn't be loaded. Try again after the limit resets, or view the changes on ${{ providerName }}.`,
      ),
    };
  }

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
