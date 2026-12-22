import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import { useGT } from "gt-react";
import type { ComponentProps, RefObject } from "react";
import { createStore, useStore } from "zustand";

import { SidebarSearchResultRow } from "./SidebarThreadRow";

type RowProps = ComponentProps<typeof SidebarSearchResultRow>;

/** Kept outside React state so moving the highlight renders the results, not the whole sidebar. */
export const createSearchHighlight = () =>
  createStore(() => ({
    /** The highlighted result, by key so rows that arrive late do not move it under Enter. */
    key: null as string | null,
    isKeyboard: false,
  }));

export type SearchHighlight = ReturnType<typeof createSearchHighlight>;

/** The first result stands in for a missing highlight. */
export const activeSearchResultIndex = (keys: ReadonlyArray<string>, key: string | null) =>
  key === null ? 0 : Math.max(0, keys.indexOf(key));

export const searchResultElementId = (index: number) => `sidebar-thread-search-result-${index}`;

const EMPTY_PROVIDER_ENTRIES: RowProps["providerEntryByInstanceId"] = new Map();

export function SidebarThreadSearchResults({
  listRef,
  ...props
}: {
  listRef: RefObject<HTMLUListElement | null>;
  results: ReadonlyArray<EnvironmentThreadShell>;
  resultKeys: ReadonlyArray<string>;
  highlight: SearchHighlight;
  routeThreadKey: string | null;
  settledThreadKeys: ReadonlySet<string>;
  projectByKey: ReadonlyMap<string, NonNullable<RowProps["project"]>>;
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  environmentLabelById: ReadonlyMap<string, string>;
  environmentMachineById: ReadonlyMap<string, RowProps["environmentMachine"]>;
  providerEntriesByEnvironment: ReadonlyMap<string, RowProps["providerEntryByInstanceId"]>;
  matchByKey: ReadonlyMap<string, NonNullable<RowProps["searchMatch"]>>;
  searchQuery: string;
  searchMatchQuery: string;
  onHighlight: RowProps["onHighlight"];
  onSelect: RowProps["onSelect"];
  onContextMenu: RowProps["onContextMenu"];
  onFileDropThreads: RowProps["onFileDropThreads"];
}) {
  const gt = useGT();
  const highlight = useStore(props.highlight);
  const activeIndex = activeSearchResultIndex(props.resultKeys, highlight.key);
  return (
    <ul
      ref={listRef}
      id="sidebar-thread-search-results"
      role="listbox"
      aria-label={gt("Thread search results")}
      className="flex flex-col gap-px"
    >
      {props.results.map((thread, index) => {
        const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        const projectKey = `${thread.environmentId}:${thread.projectId}`;
        const isHighlighted = activeIndex === index;
        const searchMatch =
          props.matchByKey.get(
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
          ) ?? null;
        const hasPullRequest =
          thread.linkedPullRequest != null ||
          thread.branchPullRequest != null ||
          (thread.pullRequests?.length ?? 0) > 0;
        return (
          <SidebarSearchResultRow
            key={threadKey}
            isSettled={props.settledThreadKeys.has(threadKey)}
            thread={thread}
            project={props.projectByKey.get(projectKey) ?? null}
            projectDisplayName={props.projectDisplayNameByKey.get(projectKey) ?? null}
            environmentLabel={props.environmentLabelById.get(thread.environmentId) ?? null}
            environmentMachine={props.environmentMachineById.get(thread.environmentId) ?? "server"}
            providerEntryByInstanceId={
              props.providerEntriesByEnvironment.get(thread.environmentId) ?? EMPTY_PROVIDER_ENTRIES
            }
            isHighlighted={isHighlighted}
            isKeyboardHighlighted={isHighlighted && highlight.isKeyboard}
            isRouteActive={props.routeThreadKey === threadKey}
            resultId={searchResultElementId(index)}
            resultIndex={index}
            searchMatch={searchMatch}
            // Rows get only the queries they show, so typing does not render the others.
            searchQuery={hasPullRequest ? props.searchQuery : ""}
            searchMatchQuery={searchMatch ? props.searchMatchQuery : ""}
            onHighlight={props.onHighlight}
            onSelect={props.onSelect}
            onContextMenu={props.onContextMenu}
            onFileDropThreads={props.onFileDropThreads}
          />
        );
      })}
    </ul>
  );
}
