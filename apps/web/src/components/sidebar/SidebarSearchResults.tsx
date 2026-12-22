import { useDndContext } from "@dnd-kit/core";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import { useGT } from "gt-react";
import { ArrowUpLeftIcon } from "lucide-react";
import { type ComponentProps, type RefObject, useRef, useState } from "react";
import { createStore, useStore } from "zustand";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { textDirection } from "../../textDirection";
import { SidebarMenuButton } from "../ui/sidebar";
import { SidebarSearchResultRow } from "./SidebarThreadRow";

type RowProps = ComponentProps<typeof SidebarSearchResultRow>;

/** Kept outside React state so moving the highlight renders the results, not the whole sidebar. */
export const createSearchHighlight = () =>
  createStore(() => ({
    /** The highlighted result, by key so rows that arrive late do not move it under Enter. */
    key: null as string | null,
    isKeyboard: false,
    scrollIntoView: true,
  }));

export type SearchHighlight = ReturnType<typeof createSearchHighlight>;

/** The first thread result stands in for a missing highlight; recent searches have none. */
export const activeSearchResultIndex = (
  keys: ReadonlyArray<string>,
  key: string | null,
  isRecent: boolean,
) => {
  const index = key === null ? -1 : keys.indexOf(key);
  return isRecent ? index : Math.max(0, index);
};

export const searchResultElementId = (index: number) => `sidebar-thread-search-result-${index}`;

const scrollRecentSearchIntoView = (node: HTMLElement | null) => {
  node?.scrollIntoView({ block: "nearest" });
};

export function SidebarRecentSearches(props: {
  queries: ReadonlyArray<string>;
  highlight: SearchHighlight;
  onHighlight: (index: number) => void;
  onSelect: (query: string) => void;
}) {
  const gt = useGT();
  const activeIndex = useStore(props.highlight, ({ key }) =>
    activeSearchResultIndex(props.queries, key, true),
  );
  const isKeyboard = useStore(props.highlight, (state) => state.isKeyboard);
  return (
    <ul
      id="sidebar-thread-search-results"
      role="listbox"
      aria-label={gt`Recent searches`}
      className="flex flex-col gap-px"
    >
      {props.queries.map((query, index) => (
        <li
          key={query}
          role="presentation"
          className="group/recent-search"
          ref={index === 0 ? scrollRecentSearchIntoView : undefined}
        >
          <SidebarMenuButton
            type="button"
            role="option"
            tabIndex={-1}
            id={searchResultElementId(index)}
            aria-selected={activeIndex === index}
            isActive={activeIndex === index}
            ref={activeIndex === index && isKeyboard ? scrollRecentSearchIntoView : undefined}
            onMouseMove={() => props.onHighlight(index)}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => props.onSelect(query)}
          >
            <span className="min-w-0 flex-1 truncate" dir={textDirection(query) ?? "auto"}>
              {query}
            </span>
            <ArrowUpLeftIcon
              aria-hidden
              className={cn(
                "size-3.5 rtl:-scale-x-100",
                activeIndex !== index && "opacity-60 group-hover/recent-search:opacity-100",
              )}
            />
          </SidebarMenuButton>
        </li>
      ))}
    </ul>
  );
}

const threadKeyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const EMPTY_PROVIDER_ENTRIES: RowProps["providerEntryByInstanceId"] = new Map();

/** The thread search results, mounting only the rows near the sidebar's viewport. */
export function SidebarThreadSearchResults({
  listRef,
  ...props
}: {
  listRef: RefObject<HTMLDivElement | null>;
  results: ReadonlyArray<EnvironmentThreadShell>;
  resultKeys: ReadonlyArray<string>;
  highlight: SearchHighlight;
  /** A highlight that left the results, which scrolls into view if it comes back. */
  lostHighlightKey: string | null;
  routeThreadKey: string | null;
  settledThreadKeys: ReadonlySet<string>;
  projectByKey: ReadonlyMap<string, NonNullable<RowProps["project"]>>;
  projectIconFallbacksByKey: ReadonlyMap<string, NonNullable<RowProps["projectIconFallbacks"]>>;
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
  const activeIndex = activeSearchResultIndex(props.resultKeys, highlight.key, false);
  const scrollIntoView = highlight.scrollIntoView || highlight.key === props.lostHighlightKey;
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const legendListRef = useRef<LegendListRef | null>(null);
  // The list corrects its scroll as it measures rows. A native one stops at the estimated place.
  const scrollActiveIntoView = useStableCallback((node: HTMLElement | null) => {
    if (node)
      void legendListRef.current?.scrollIndexIntoView({ index: activeIndex, animated: false });
  });
  const draggedId = useDndContext().active?.id;
  const matchOf = (thread: EnvironmentThreadShell) =>
    props.matchByKey.get(
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    ) ?? null;
  const renderResult = (thread: EnvironmentThreadShell, index: number) => {
    const threadKey = threadKeyOf(thread);
    const projectKey = `${thread.environmentId}:${thread.projectId}`;
    const isHighlighted = activeIndex === index;
    return (
      <SidebarSearchResultRow
        isSettled={props.settledThreadKeys.has(threadKey)}
        thread={thread}
        project={props.projectByKey.get(projectKey) ?? null}
        projectIconFallbacks={props.projectIconFallbacksByKey.get(projectKey)}
        projectDisplayName={props.projectDisplayNameByKey.get(projectKey) ?? null}
        environmentLabel={props.environmentLabelById.get(thread.environmentId) ?? null}
        environmentMachine={props.environmentMachineById.get(thread.environmentId) ?? "server"}
        providerEntryByInstanceId={
          props.providerEntriesByEnvironment.get(thread.environmentId) ?? EMPTY_PROVIDER_ENTRIES
        }
        isHighlighted={isHighlighted}
        isKeyboardHighlighted={isHighlighted && highlight.isKeyboard}
        scrollIntoView={isHighlighted && scrollIntoView}
        onScrollIntoView={scrollActiveIntoView}
        isRouteActive={props.routeThreadKey === threadKey}
        resultId={searchResultElementId(index)}
        resultIndex={index}
        resultCount={props.results.length}
        searchMatch={matchOf(thread)}
        searchQuery={props.searchQuery}
        searchMatchQuery={props.searchMatchQuery}
        onHighlight={props.onHighlight}
        onSelect={props.onSelect}
        onContextMenu={props.onContextMenu}
        onFileDropThreads={props.onFileDropThreads}
      />
    );
  };
  return (
    <div
      ref={(node) => {
        listRef.current = node;
        if (node) setViewport(node.closest<HTMLElement>('[data-slot="scroll-area-viewport"]'));
      }}
      id="sidebar-thread-search-results"
      role="listbox"
      aria-label={gt`Thread search results`}
    >
      <LegendList<EnvironmentThreadShell>
        ref={legendListRef}
        scrollElement={viewport}
        data={props.results}
        keyExtractor={threadKeyOf}
        // Rows with a message excerpt are taller, so their measured heights average separately.
        getItemType={(thread) => (matchOf(thread) ? "excerpt" : "title")}
        renderItem={({ item, index }) => renderResult(item, index)}
        // Mounted rows render again when this changes, and it closes over all they read.
        extraData={renderResult}
        // The search box points at the active option, and a drag needs its row, so both stay
        // mounted while scrolled away.
        alwaysRender={{
          keys: [props.resultKeys[activeIndex], draggedId].filter((key) => typeof key === "string"),
        }}
        estimatedItemSize={36}
        drawDistance={160}
        recycleItems={false}
        contentContainerStyle={{ gap: 1 }}
      />
    </div>
  );
}
