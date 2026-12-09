import {
  createIssueChildrenAtoms,
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  signalIssueFocus,
  signalIssuePoll,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type MergedIssueList,
} from "@t3tools/client-runtime/state/issues";
import { ADO_POLL_INTERVAL_MS, shouldAdoPoll } from "@t3tools/shared/adoFreshness";
import { useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  IssueBoard,
  IssueChildren,
  IssueScopeRef,
  IssueState,
  ThreadIssueLink,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { issueChildrenKey } from "./issueChildrenKey";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";

export type { IssueListTarget };
export { issueChildrenKey };

export const issueEnvironment = createIssueEnvironmentAtoms(connectionAtomRuntime);

/**
 * Tells every shown issue query when the window comes back into sight or focus, and polls during
 * working hours while it stays focused and visible. Each query reads again only if its answer is
 * past the freshness window (`@t3tools/shared/adoFreshness`), so nothing here forces a read.
 */
function watchIssueFreshness() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const visible = () => document.visibilityState === "visible";
  window.addEventListener("focus", () => signalIssueFocus(appAtomRegistry));
  document.addEventListener("visibilitychange", () => {
    if (visible()) signalIssueFocus(appAtomRegistry);
  });
  window.setInterval(() => {
    if (shouldAdoPoll(Date.now(), { focused: document.hasFocus(), visible: visible() })) {
      signalIssuePoll(appAtomRegistry);
    }
  }, ADO_POLL_INTERVAL_MS);
}
watchIssueFreshness();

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
    // The refresh button reads past every cache, and the board and pickers shown with the list.
    refresh: () => {
      mergedIssueLists.refresh(appAtomRegistry, targets, "manual");
      issueEnvironment.refreshShownWithList(appAtomRegistry);
    },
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

const issueChildren = createIssueChildrenAtoms(issueEnvironment.children);

/** The sub-tasks of the given parents, asked for in batches; keys already read are not re-asked. */
export function useIssueChildren(
  scope: IssueScopeRef & { readonly environmentId: EnvironmentId },
  parentKeys: ReadonlyArray<string>,
) {
  return useAtomValue(issueChildren.atom(scope, parentKeys));
}

const issueChildrenForScopes = Atom.family((key: string) =>
  Atom.make(
    (get): { readonly byParent: ReadonlyMap<string, IssueChildren>; readonly failed: boolean } => {
      const targets = JSON.parse(key) as ReadonlyArray<IssueChildrenScopeTarget>;
      const byParent = new Map<string, IssueChildren>();
      let failed = false;
      for (const target of targets) {
        const merged = get(issueChildren.atom(target.scope, target.parentKeys));
        failed ||= merged.failed;
        for (const [parentKey, children] of merged.byParent) {
          byParent.set(
            issueChildrenKey(target.scope.environmentId, target.scope, parentKey),
            children,
          );
        }
      }
      return { byParent, failed };
    },
  ).pipe(Atom.withLabel(`issues:children:scopes:${key}`)),
);

export interface IssueChildrenScopeTarget {
  readonly scope: IssueScopeRef & { readonly environmentId: EnvironmentId };
  readonly parentKeys: ReadonlyArray<string>;
}

/** `useIssueChildren` across several scopes at once, for a list that spans them. */
export function useIssueChildrenForScopes(targets: ReadonlyArray<IssueChildrenScopeTarget>) {
  return useAtomValue(issueChildrenForScopes(JSON.stringify(targets)));
}

export type IssueBoardScope = IssueScopeRef & { readonly environmentId: EnvironmentId };

const issueBoardsForScopes = Atom.family((key: string) =>
  Atom.make(
    (
      get,
    ): {
      readonly boards: ReadonlyArray<IssueBoard>;
      readonly isLoading: boolean;
      readonly failed: boolean;
    } => {
      const scopes = JSON.parse(key) as ReadonlyArray<IssueBoardScope>;
      const boards: IssueBoard[] = [];
      let isLoading = false;
      let failed = false;
      for (const { environmentId, ...input } of scopes) {
        const result = get(issueEnvironment.board({ environmentId, input }));
        isLoading ||= result.waiting || AsyncResult.isInitial(result);
        failed ||= AsyncResult.isFailure(result);
        const board = selectEnvironmentQueryData(result);
        if (board !== null) boards.push(board);
      }
      return { boards, isLoading, failed };
    },
  ).pipe(Atom.withLabel(`issues:board:scopes:${key}`)),
);

/** The board layout of each scope the board shows, read only while the board is open. */
export function useIssueBoards(scopes: ReadonlyArray<IssueBoardScope>) {
  return useAtomValue(issueBoardsForScopes(JSON.stringify(scopes)));
}
