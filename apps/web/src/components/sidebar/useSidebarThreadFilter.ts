import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { useNeedsYouFilterStore } from "./needsYouFilterStore";
import {
  filterSidebarThreadList,
  type SidebarThreadFilterResult,
} from "./sidebarThreadFilter.logic";
import { uniqueSidebarViewsState } from "./sidebarViews";
import { effectiveListOrder, type ThreadListOrder } from "./threadListLens";

const NO_VISITS: Readonly<Record<string, string>> = {};

export type SidebarThreadFilter = SidebarThreadFilterResult & {
  /** For the subagent tree: the parents to open, or null when no filter is active. */
  readonly reveal: {
    readonly keys: ReadonlySet<string>;
    /** Matches inside a subagent branch; the groups holding them open. */
    readonly matches: ReadonlySet<string>;
    readonly token: string;
  } | null;
};

/** The order the thread list takes now: the applied view's own, or the saved sort. */
export function useListOrder(): ThreadListOrder {
  const viewId = useNeedsYouFilterStore((state) => state.viewId);
  const viewOrder = useClientSettings((settings) =>
    viewId === null
      ? undefined
      : settings.sidebarSavedViews.find((view) => view.id === viewId)?.order,
  );
  const preferredOrder = useClientSettings((settings) => settings.sidebarThreadListOrder);
  return effectiveListOrder(viewOrder, preferredOrder);
}

/** The thread list under the lens the rail, a sidebar view or the filter menu applied. */
export function useSidebarThreadFilter(
  threads: ReadonlyArray<SidebarThreadSummary>,
  list: {
    readonly scopedProjectKeys: ReadonlySet<string> | null;
    readonly delegatedUnderParent: ReadonlySet<string>;
    readonly subagentTreeEnabled: boolean;
    readonly routeKey: string | null;
  },
): SidebarThreadFilter {
  const active = useNeedsYouFilterStore();
  const views = useClientSettings(
    (settings) => uniqueSidebarViewsState(settings.sidebarSavedViews, []).views,
  );
  const order = useListOrder();
  // Visits only matter to an active filter; without one the sidebar ignores them, so a visit to
  // a thread does not re-render the whole sidebar.
  const localLastVisitedAtByKey = useUiStateStore((state) =>
    active.statuses.length === 0 ? NO_VISITS : state.threadLastVisitedAtById,
  );
  // The minute tick is a UTC minute; complete it to the instant it names, as the rail does.
  const now = `${useNowMinute()}:00.000Z`;
  const result = filterSidebarThreadList({
    ...list,
    threads,
    active: active.order === order ? active : { ...active, order },
    views,
    localLastVisitedAtByKey,
    now,
  });
  return {
    ...result,
    reveal: result.active
      ? {
          keys: result.revealKeys,
          matches: result.nestedMatchKeys,
          token: `${result.statuses.join(",")}:${[...result.projectIds].toSorted().join(",")}:${active.viewId ?? ""}`,
        }
      : null,
  };
}
