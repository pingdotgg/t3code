import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type MergedIssueList,
} from "@t3tools/client-runtime/state/issues";
import { useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  IssueState,
  IssueTrackerConnectionList,
  ThreadIssueLink,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { Atom, AsyncResult } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { issueTrackerEnvironment } from "./issueTrackers";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";

export type { IssueListTarget };

export const issueEnvironment = createIssueEnvironmentAtoms(connectionAtomRuntime);

const linkedIssueRef = ({ projectId, tracker, host, scope, key }: ThreadIssueLink) => ({
  projectId,
  tracker,
  host,
  scope,
  key,
});

export function useLinkedIssueDetail(
  environmentId: EnvironmentId,
  link: ThreadIssueLink | undefined,
  mountScope?: "sidebar" | "thread-details" | "linked-items" | "sidebar-tooltip",
) {
  const issuesSupported = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) =>
      link !== undefined && configs.get(environmentId)?.environment.capabilities.issues === true,
  );
  return useEnvironmentQuery(
    link && issuesSupported
      ? issueEnvironment.detail({ environmentId, input: linkedIssueRef(link) }, mountScope)
      : null,
  ).data;
}

const emptySidebarIssueState = Atom.make<IssueState | null>(null);

export function useSidebarLinkedIssueState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const issuesSupported = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) =>
      Boolean(links?.length) &&
      configs.get(environmentId)?.environment.capabilities.issues === true,
  );
  const aggregate =
    links?.length && issuesSupported
      ? Atom.make((get): IssueState | null => {
          const states = links.map(
            (link) =>
              selectEnvironmentQueryData(
                get(
                  issueEnvironment.detail(
                    { environmentId, input: linkedIssueRef(link) },
                    "sidebar",
                  ),
                ),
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

const mergedIssueLists = createMergedIssueListAtoms(issueEnvironment, formatEnvironmentQueryError);

/** The same listing read across every connected environment, as the pull-request page does. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>): MergedIssueList & {
  readonly readAnswers: () => MergedIssueList["answers"];
  readonly refresh: () => void;
  readonly reload: () => void;
  readonly retry: () => void;
} {
  const list = mergedIssueLists.atom(targets);
  const view = useAtomValue(list);
  return {
    ...view,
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

const mergedIssueCandidates = createMergedIssueCandidatesAtoms(
  issueEnvironment.candidates,
  formatEnvironmentQueryError,
);

/** The labels and people of every scope a list filter covers; no targets reads nothing. */
export function useIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  return useAtomValue(mergedIssueCandidates.atom(targets));
}

// One atom per environment set, so the source toggle reads every environment's standalone
// tracker connections with a stable hook count. A failed read is `false` (settled but unknown),
// so it is never mistaken for a pending one.
const issueTrackerConnections = Atom.family((environmentIds: string) =>
  Atom.make((get): ReadonlyMap<EnvironmentId, IssueTrackerConnectionList | null | false> => {
    const connections = new Map<EnvironmentId, IssueTrackerConnectionList | null | false>();
    for (const environmentId of JSON.parse(environmentIds) as ReadonlyArray<EnvironmentId>) {
      const result = get(issueTrackerEnvironment.connections({ environmentId, input: {} }));
      connections.set(
        environmentId,
        AsyncResult.isFailure(result) ? false : selectEnvironmentQueryData(result),
      );
    }
    return connections;
  }).pipe(Atom.withEquality(Equal.equals)),
);

/** Each environment's standalone tracker connections; `null` while an environment answers, `false` when its read failed. */
export function useIssueTrackerConnections(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyMap<EnvironmentId, IssueTrackerConnectionList | null | false> {
  return useAtomValue(issueTrackerConnections(JSON.stringify(environmentIds)));
}
