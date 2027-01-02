import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  linkedIssueSummaryTrackers,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type SidebarIssueSummary,
} from "@t3tools/client-runtime/state/issues";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadIssueLink } from "@t3tools/contracts/issue";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { appAtomRegistry } from "./atom-registry";
import { formatEnvironmentQueryError } from "./query";

export const issueEnvironment = createIssueEnvironmentAtoms(connectionAtomRuntime);

const emptySidebarIssueSummary = Atom.make<SidebarIssueSummary>({
  state: null,
  openIndices: null,
});

export function useSidebarLinkedIssueSummary(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const trackers = useAtomValue(environmentPresentations.serverConfigsAtom, (configs) => {
    const capabilities = links?.length
      ? configs.get(environmentId)?.environment.capabilities
      : undefined;
    return capabilities?.issues === true ? linkedIssueSummaryTrackers(capabilities) : null;
  });
  const aggregate =
    links?.length && trackers
      ? issueEnvironment.sidebarSummary(environmentId, links, trackers)
      : emptySidebarIssueSummary;
  return useAtomValue(aggregate);
}

const mergedIssueLists = createMergedIssueListAtoms(issueEnvironment);

/** One listing read across every environment asked. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>) {
  const list = mergedIssueLists.atom(targets);
  const { failure, ...view } = useAtomValue(list);
  const m = useMessages();
  return {
    ...view,
    error: failure === null ? null : formatEnvironmentQueryError(failure, m),
    readAnswers: () => appAtomRegistry.get(list).answers,
    refresh: () => mergedIssueLists.refresh(appAtomRegistry, targets, "manual"),
  };
}

/** After a write the list cannot see, such as a new issue filed from a sheet. */
export function refreshIssueLists(environmentId: EnvironmentId) {
  mergedIssueLists.refreshEnvironment(appAtomRegistry, environmentId);
}

const mergedIssueCandidates = createMergedIssueCandidatesAtoms(issueEnvironment.candidates);

/** The labels and people of every scope a list filter covers; no targets reads nothing. */
export function useIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  const { failure, ...view } = useAtomValue(mergedIssueCandidates.atom(targets));
  const m = useMessages();
  return { ...view, error: failure === null ? null : formatEnvironmentQueryError(failure, m) };
}

/** Asks again only the scopes that failed; the ones that answered keep their answer. */
export function refreshIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  mergedIssueCandidates.retry(appAtomRegistry, targets);
}
