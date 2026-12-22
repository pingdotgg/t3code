import { useDndContext } from "@dnd-kit/core";
import { LegendList } from "@legendapp/list/react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react";
import { type ReactElement, type RefObject, useState } from "react";

const resultKey = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/** The thread search results, mounting only the rows near the sidebar's viewport. */
export function SidebarSearchResultList(props: {
  listRef: RefObject<HTMLDivElement | null>;
  results: ReadonlyArray<EnvironmentThreadShell>;
  activeKey: string | undefined;
  /** Mounted rows render again whenever this changes, so it closes over all they read. */
  renderResult: (thread: EnvironmentThreadShell, index: number) => ReactElement;
}) {
  const gt = useGT();
  const { listRef, results, activeKey, renderResult } = props;
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const draggedId = useDndContext().active?.id;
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
        scrollElement={viewport}
        data={results}
        keyExtractor={resultKey}
        renderItem={({ item, index }) => renderResult(item, index)}
        extraData={renderResult}
        // The search box points at the active option, and a drag needs its row, so both stay
        // mounted while scrolled away.
        alwaysRender={{
          keys: [activeKey, draggedId].filter((key) => typeof key === "string"),
        }}
        estimatedItemSize={36}
        drawDistance={160}
        recycleItems={false}
        contentContainerStyle={{ gap: 1 }}
      />
    </div>
  );
}
