import { useAtomValue } from "@effect/atom-react";
import { issueLabelSearchView } from "@t3tools/client-runtime/issue-selection";
import type { IssueCandidatesTarget } from "@t3tools/client-runtime/state/issues";
import { ISSUE_CANDIDATES_QUERY_MAX_LENGTH, type IssueLabelCandidate } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { mergedIssueCandidates } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";

function labelSearchTargets(scopes: ReadonlyArray<IssueCandidatesTarget>, labelQuery: string) {
  const targets = new Map<string, IssueCandidatesTarget>();
  for (const {
    environmentId,
    input: { projectId, tracker, host, scope },
  } of scopes) {
    // Jira autocomplete is site-wide and these scopes share one project's account binding.
    const key = JSON.stringify([
      environmentId,
      projectId,
      tracker,
      host,
      tracker === "jira" ? null : scope,
    ]);
    if (!targets.has(key)) {
      targets.set(key, { environmentId, input: { projectId, tracker, host, scope, labelQuery } });
    }
  }
  return [...targets.values()];
}

export function useIssueLabelSearch(input: {
  readonly query: string;
  readonly labels: ReadonlyArray<IssueLabelCandidate>;
  readonly retained: ReadonlyArray<IssueLabelCandidate>;
  readonly scopes: ReadonlyArray<IssueCandidatesTarget>;
  readonly localOnlyLabelsTruncated: boolean;
}) {
  const query = input.query.trim();
  const searchable = input.scopes.length > 0 && query.length <= ISSUE_CANDIDATES_QUERY_MAX_LENGTH;
  const [debouncedQuery, setDebouncedQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const targets =
    searchable && query && query === debouncedQuery ? labelSearchTargets(input.scopes, query) : [];
  const remote = useAtomValue(mergedIssueCandidates.atom(targets));
  const view = issueLabelSearchView({
    data: { labels: input.labels, labelSearch: searchable, truncated: false },
    retained: input.retained,
    query,
    debouncedQuery,
    search: {
      data:
        targets.length > 0
          ? {
              labels: remote.labels,
              truncated: remote.truncated || remote.isPending || !!remote.error,
            }
          : null,
      isPending: remote.isPending,
      error: remote.error,
    },
  });
  return {
    ...view,
    truncated:
      input.localOnlyLabelsTruncated ||
      (targets.length > 0 ? view.truncated : input.scopes.length > 0),
    retry: () => mergedIssueCandidates.retry(appAtomRegistry, targets),
  };
}
