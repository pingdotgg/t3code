import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import { useFocusEffect } from "@react-navigation/native";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  threadSearchMatchThread,
  type EnvironmentThreadSearchMatch,
} from "@t3tools/client-runtime/state/thread-search";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useThreadSearch } from "../../state/queries";
import { requestThreadMessageJump } from "../threads/threadMessageJump";
import { useCallback, useMemo, useState } from "react";

import { useEnvironments } from "../../state/environments";
import { useArchivedThreadListActions } from "../home/useThreadListActions";
import {
  ArchivedThreadsScreen,
  type ArchivedThreadsHeaderEnvironment,
} from "./ArchivedThreadsScreen";
import { buildArchivedThreadGroups, type ArchivedThreadSortOrder } from "./archivedThreadList";
import {
  refreshArchivedThreadsForEnvironment,
  useArchivedThreadSnapshots,
} from "./useArchivedThreadSnapshots";

export function ArchivedThreadsRouteScreen() {
  const selectDetail = useSelectWorkspaceDetail();
  const { environments: allEnvironments } = useEnvironments();
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [sortOrder, setSortOrder] = useState<ArchivedThreadSortOrder>("newest");
  const environments = useMemo<ReadonlyArray<ArchivedThreadsHeaderEnvironment>>(
    () =>
      orderPinnedEnvironmentsFirst(
        Arr.sort(
          allEnvironments
            .filter(
              (environment) =>
                environment.entry.enabled && environment.connection.phase === "connected",
            )
            .map((environment) => ({
              environmentId: environment.environmentId,
              label: environment.label,
              isPinned: environment.pinned,
            })),
          Order.mapInput(Order.String, (environment: ArchivedThreadsHeaderEnvironment) =>
            environment.label.toLocaleLowerCase(),
          ),
        ),
        (environment) => environment.isPinned,
      ),
    [allEnvironments],
  );
  const activeSelectedEnvironmentId = environments.some(
    (environment) => environment.environmentId === selectedEnvironmentId,
  )
    ? selectedEnvironmentId
    : null;
  const environmentIds = useMemo(
    () => environments.map((environment) => environment.environmentId),
    [environments],
  );
  const environmentLabels = useMemo(
    () =>
      Object.fromEntries(
        environments.map((environment) => [environment.environmentId, environment.label]),
      ),
    [environments],
  );
  const { error, isLoading, refresh, snapshots } = useArchivedThreadSnapshots(environmentIds);
  const archivedMessageSearch = useThreadSearch(environmentIds, searchQuery, {
    archivedOnly: true,
    expanded: true,
  });
  const messageMatchByKey = useMemo(
    () =>
      new Map<string, EnvironmentThreadSearchMatch>(
        archivedMessageSearch.matches.map((match) => [
          scopedThreadKey(match.environmentId, match.threadId),
          match,
        ]),
      ),
    [archivedMessageSearch.matches],
  );
  const groups = useMemo(
    () =>
      buildArchivedThreadGroups({
        snapshots,
        environmentLabels,
        environmentId: activeSelectedEnvironmentId,
        searchQuery,
        sortOrder,
        messageMatchByKey,
      }),
    [
      activeSelectedEnvironmentId,
      environmentLabels,
      messageMatchByKey,
      searchQuery,
      snapshots,
      sortOrder,
    ],
  );
  const handleOpenThread = (
    thread: EnvironmentThreadShell,
    match: EnvironmentThreadSearchMatch | undefined,
  ) => {
    const target = match
      ? threadSearchMatchThread(match)
      : { environmentId: thread.environmentId, threadId: thread.id };
    if (match?.messageId) {
      requestThreadMessageJump(
        scopedThreadKey(target.environmentId, target.threadId),
        match.messageId,
      );
    }
    selectDetail({ name: "Thread", params: target });
  };
  const refreshChangedEnvironment = (thread: { readonly environmentId: EnvironmentId }) => {
    refreshArchivedThreadsForEnvironment(thread.environmentId);
  };
  const { unarchiveThread, confirmDeleteThread } =
    useArchivedThreadListActions(refreshChangedEnvironment);

  useFocusEffect(
    useCallback(() => {
      refresh();
    }, [refresh]),
  );

  return (
    <ArchivedThreadsScreen
      environments={environments}
      error={error}
      groups={groups}
      isLoading={isLoading}
      isSearchingMessages={archivedMessageSearch.isPending}
      hasMoreMessageMatches={archivedMessageSearch.hasMore}
      messageMatchByKey={messageMatchByKey}
      onOpenThread={handleOpenThread}
      onDeleteThread={confirmDeleteThread}
      onEnvironmentChange={setSelectedEnvironmentId}
      onRefresh={refresh}
      onSearchQueryChange={setSearchQuery}
      onSortOrderChange={setSortOrder}
      onUnarchiveThread={unarchiveThread}
      searchQuery={searchQuery}
      selectedEnvironmentId={activeSelectedEnvironmentId}
      sortOrder={sortOrder}
    />
  );
}
