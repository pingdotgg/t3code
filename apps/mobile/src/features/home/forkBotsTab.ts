import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useMemo } from "react";

import { useEnabledNavigationTabs } from "../layout/workspace/navigation-tabs";
import { useWorkspaceTabsSelector } from "../layout/workspace/WorkspaceTabsContext";
import { forkBotsTabThreads, type ForkBotsTabView } from "../layout/workspace/forkBotsTabState";

const NO_PENDING_TASKS: readonly never[] = [];

/** fork: bots-tab. Home's props for the tab it is drawn in. */
export function useForkBotsTabProps<
  Props extends {
    readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    readonly pendingTasks: ReadonlyArray<unknown>;
    readonly searchQuery: string;
  },
>(props: Props): Props {
  const botsTab = useWorkspaceTabsSelector((state) => state.selectedTab === "bots") === true;
  const split = useEnabledNavigationTabs().includes("bots");
  const searching = props.searchQuery.trim().length > 0;
  const view: ForkBotsTabView = botsTab ? "bots" : split && !searching ? "chats" : "all";
  const threads = useMemo(() => forkBotsTabThreads(props.threads, view), [props.threads, view]);
  if (view === "all") return props;
  return { ...props, threads, ...(botsTab ? { pendingTasks: NO_PENDING_TASKS } : {}) };
}
