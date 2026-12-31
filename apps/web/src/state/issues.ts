import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  linkedIssueSummaryTrackers,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type MergedIssueList,
} from "@t3tools/client-runtime/state/issues";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueState, ThreadIssueLink } from "@t3tools/contracts/issue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQueryData } from "./query";

export type { IssueListTarget };

export const issueEnvironment = createIssueEnvironmentAtoms(connectionAtomRuntime);

function useLinkedIssueSummaryTrackers(environmentId: EnvironmentId, enabled: boolean) {
  const capabilities = useAtomValue(environmentPresentations.serverConfigsAtom, (configs) =>
    enabled ? configs.get(environmentId)?.environment.capabilities : undefined,
  );
  return capabilities?.issues === true ? linkedIssueSummaryTrackers(capabilities) : null;
}

export function useLinkedIssueDetail(
  environmentId: EnvironmentId,
  link: ThreadIssueLink | undefined,
  mountScope?: "sidebar" | "thread-details" | "linked-items" | "sidebar-tooltip",
) {
  const trackers = useLinkedIssueSummaryTrackers(environmentId, link !== undefined);
  return useEnvironmentQueryData(
    link && trackers ? issueEnvironment.linked(environmentId, link, trackers, mountScope) : null,
  );
}

const emptySidebarIssueState = Atom.make<IssueState | null>(null);

export function useSidebarLinkedIssueState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const trackers = useLinkedIssueSummaryTrackers(environmentId, Boolean(links?.length));
  const aggregate =
    links?.length && trackers
      ? issueEnvironment.sidebarState(environmentId, links, trackers)
      : emptySidebarIssueState;
  return useAtomValue(aggregate);
}

const noSidebarIssue = Atom.make(AsyncResult.initial<{ readonly title: string }>());

const titleOf = (result: AsyncResult.AsyncResult<{ readonly title: string } | null, unknown>) =>
  selectEnvironmentQueryData(result)?.title;

/** The title now, from the reader `useSidebarLinkedIssueState` keeps; a link keeps its first one. */
export function useSidebarLinkedIssueTitle(
  environmentId: EnvironmentId,
  link: ThreadIssueLink | undefined,
) {
  const trackers = useLinkedIssueSummaryTrackers(environmentId, link !== undefined);
  return useAtomValue(
    link && trackers
      ? issueEnvironment.linked(environmentId, link, trackers, "sidebar")
      : noSidebarIssue,
    titleOf,
  );
}

const mergedIssueLists = createMergedIssueListAtoms(issueEnvironment);

/** The same listing read across every connected environment, as the pull-request page does. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>): Omit<
  MergedIssueList,
  "failure"
> & {
  readonly error: string | null;
  readonly readAnswers: () => MergedIssueList["answers"];
  readonly refresh: () => void;
  readonly reload: () => void;
  readonly retry: () => void;
} {
  const list = mergedIssueLists.atom(targets);
  const { failure, ...view } = useAtomValue(list);
  const m = useMessages();
  return {
    ...view,
    error: failure === null ? null : formatEnvironmentQueryError(failure, m),
    readAnswers: () => appAtomRegistry.get(list).answers,
    refresh: () => mergedIssueLists.refresh(appAtomRegistry, targets, "manual"),
    reload: () => mergedIssueLists.refresh(appAtomRegistry, targets, "background"),
    retry: () => mergedIssueLists.retry(appAtomRegistry, targets),
  };
}

/** After a write made beside the list, such as a state change in the detail panel. */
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
