import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type MergedIssueList,
} from "@t3tools/client-runtime/state/issues";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import {
  URL_ISSUE_TRACKER,
  type EnvironmentId,
  type IssueState,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQueryData } from "./query";

export type { IssueListTarget };

export const issueEnvironment = createIssueEnvironmentAtoms(connectionAtomRuntime);

const linkedIssueRef = ({ projectId, tracker, host, scope, key }: ThreadIssueLink) => ({
  projectId,
  tracker,
  host,
  scope,
  key,
});

function useLinkedIssueReadMode(environmentId: EnvironmentId, enabled: boolean) {
  return useAtomValue(environmentPresentations.serverConfigsAtom, (configs) => {
    if (!enabled) return null;
    const capabilities = configs.get(environmentId)?.environment.capabilities;
    if (capabilities?.issues !== true) return null;
    return capabilities.gitLabIssueSummaries === true ? "summary" : "detail";
  });
}

function linkedIssueQuery(
  environmentId: EnvironmentId,
  link: ThreadIssueLink,
  mode: "summary" | "detail",
  mountScope?: string,
) {
  const target = { environmentId, input: linkedIssueRef(link) };
  return mode === "summary" && link.tracker === "gitlab"
    ? issueEnvironment.summary(target, mountScope)
    : issueEnvironment.detail(target, mountScope);
}

export function useLinkedIssueDetail(
  environmentId: EnvironmentId,
  link: ThreadIssueLink | undefined,
  mountScope?: "sidebar" | "thread-details" | "linked-items" | "sidebar-tooltip",
) {
  // A link saved by URL alone has no tracker to read.
  const mode = useLinkedIssueReadMode(
    environmentId,
    link !== undefined && link.tracker !== URL_ISSUE_TRACKER,
  );
  return useEnvironmentQueryData(
    link && mode ? linkedIssueQuery(environmentId, link, mode, mountScope) : null,
  );
}

const emptySidebarIssueState = Atom.make<IssueState | null>(null);

export function useSidebarLinkedIssueState(
  environmentId: EnvironmentId,
  allLinks: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const links = allLinks?.filter((link) => link.tracker !== URL_ISSUE_TRACKER);
  const mode = useLinkedIssueReadMode(environmentId, Boolean(links?.length));
  const aggregate =
    links?.length && mode
      ? Atom.make((get): IssueState | null => {
          const states = links.map(
            (link) =>
              selectEnvironmentQueryData(
                get(linkedIssueQuery(environmentId, link, mode, "sidebar")),
              )?.state,
          );
          const open = states.find((state) => state?.category === "open");
          if (open !== undefined) return open;
          if (states.includes(undefined)) return null;
          return (
            states.find((state) => state?.closeReason && state.closeReason !== "completed") ??
            states[0] ??
            null
          );
        })
      : emptySidebarIssueState;
  return useAtomValue(aggregate);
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
