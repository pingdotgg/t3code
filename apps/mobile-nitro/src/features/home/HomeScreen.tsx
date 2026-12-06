import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  getThreadListV2OrderedSection,
  THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  threadListInboxReturns,
  threadListV2LayoutTime,
  type ThreadListV2ThreadListItem,
} from "@t3tools/client-runtime/state/thread-list";
import { computeThreadMoveAvailability } from "@t3tools/client-runtime/state/thread-order";
import {
  areAllVisibleThreadsSelected,
  enterThreadSelection,
  exitThreadSelection,
  IDLE_THREAD_SELECTION,
  pruneThreadSelection,
  removeSelectedThreadKeys,
  resolveBulkThreadActions,
  threadSelectionKey,
  toggleSelectAllThreads,
  toggleThreadSelection,
  type ThreadSelectionState,
} from "@t3tools/client-runtime/state/thread-selection";
import {
  groupProjectIdsByEnvironment,
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  type EnvironmentThreadSearchMatch,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import {
  deriveHomeEmptyState,
  workspaceConnectionStatusPresentation,
} from "@t3tools/client-runtime/state/workspace";
import {
  buildHomeProjectScopes,
  resolveHomeProjectFilterScope,
  sortHomeProjectScopes,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { createThreadRowProviderInstanceResolver } from "@t3tools/client-runtime/state/thread-provider-instance";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  withoutSidebarRowItem,
} from "@t3tools/client-runtime/thread-row-layout";
import {
  type EnvironmentId,
  type EnvironmentMachineKind,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { msg } from "gt-i18n";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Platform } from "nitro-ui-core";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import {
  createListDataSource,
  List,
  type ListDataSourceConfig,
  type ListItem,
  type ListRenderers,
  View,
} from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import {
  markEnvironmentShellSubmitted,
  markFirstThreadRowsSubmitted,
  markLiveThreadShellSubmitted,
} from "../../platform/startupTrace.ts";
import type { DetailRoutes } from "../../routes.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import {
  environmentOperateScopesAtom,
  threadShellSyncAtom,
  threadListEnvironmentsAtom,
  useDeadlinePassed,
  useThreadListNow,
  useThreadSearch,
  workspaceConnections,
  workspaceStateAtom,
} from "../../state/threadList.ts";
import {
  launchingChatsAtom,
  type PendingTask,
  pendingTasksAtom,
  withLaunchingThreads,
} from "../../state/threadOutbox.ts";
import { pendingThreadOrderAtom } from "../../state/threadOrder.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { type ChipButton, MenuChips } from "../../ui/MenuChips.tsx";
import {
  type FilterGroup,
  filterGroup,
  filterMenu,
  NavigationBar,
} from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic, isListScrolling, waitForScrollIdle } from "../../ui/uikit.ts";
import { HostPressurePill } from "./HostPressurePill.tsx";
import * as Actions from "./threadListActions.ts";
import { ThreadListSelectionBar } from "./ThreadListSelectionBar.tsx";
import { openAppLink, useSelectedSplitDetail } from "../../navigation/rootNavigation.ts";
import { selectSplitDetail, useIsSplitExpanded, useSplitRole } from "../../navigation/splitView.ts";
import {
  nextEnvironmentId,
  threadJumpIndex,
  useHardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands.ts";
import { PendingTaskRow } from "./PendingTaskRow.tsx";
import { HomeEmptyState, ListEmptyCard, ShelfHeader, ShowMoreRow } from "./ThreadListParts.tsx";
import {
  ThreadListRow,
  threadRowsEqual,
  type ThreadRowContext,
  type ThreadRowData,
} from "./ThreadListRow.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";

type ShelfKind = "working" | "snoozed" | "settled";

// Card and slim rows are different view trees; separate cell types let UIKit reuse a cell that
// already holds the right one, so React updates it instead of rebuilding it mid-scroll.
type Rows = {
  chips: { readonly groups: ReadonlyArray<FilterGroup | ChipButton> };
  thread: ThreadRowData;
  threadSlim: ThreadRowData;
  pending: {
    readonly task: PendingTask;
    readonly showDivider: boolean;
    readonly environmentLabel: string | null;
    readonly machine: EnvironmentMachineKind | undefined;
  };
  shelf: {
    readonly kind: ShelfKind;
    readonly count: number;
    readonly expanded: boolean;
    readonly onToggle: () => void;
  };
  showMore: { readonly hiddenCount: number; readonly onPress: () => void };
  empty: { readonly title: string; readonly detail: string };
};

const SHELF_PREFERENCE = {
  working: "threadListWorkingShelfExpanded",
  snoozed: "threadListSnoozedShelfExpanded",
  settled: "threadListSettledShelfExpanded",
} as const;

const renderers: ListRenderers<Rows> = {
  chips: ({ item }) => <MenuChips groups={item.data.groups} />,
  thread: ({ item }) => <ThreadListRow {...item.data} />,
  threadSlim: ({ item }) => <ThreadListRow {...item.data} />,
  pending: ({ item }) => (
    <PendingTaskRow
      task={item.data.task}
      showDivider={item.data.showDivider}
      environmentLabel={item.data.environmentLabel}
      machine={item.data.machine}
    />
  ),
  shelf: ({ item }) => (
    <ShelfHeader
      kind={item.data.kind}
      count={item.data.count}
      expanded={item.data.expanded}
      onToggle={item.data.onToggle}
    />
  ),
  showMore: ({ item }) => (
    <ShowMoreRow hiddenCount={item.data.hiddenCount} onPress={item.data.onPress} />
  ),
  empty: ({ item }) => <ListEmptyCard title={item.data.title} detail={item.data.detail} />,
};

const sameThreadRow = (left: { data: ThreadRowData }, right: { data: ThreadRowData }) =>
  threadRowsEqual(left.data, right.data);

const rowContent: NonNullable<ListDataSourceConfig<Rows>["isContentEqualByType"]> = {
  chips: (left, right) => left.key === right.key,
  thread: sameThreadRow,
  threadSlim: sameThreadRow,
  pending: (left, right) =>
    left.data.task === right.data.task &&
    left.data.showDivider === right.data.showDivider &&
    left.data.environmentLabel === right.data.environmentLabel &&
    left.data.machine === right.data.machine,
  shelf: (left, right) =>
    left.data.count === right.data.count && left.data.expanded === right.data.expanded,
  showMore: (left, right) => left.data.hiddenCount === right.data.hiddenCount,
  empty: (left, right) =>
    left.data.title === right.data.title && left.data.detail === right.data.detail,
};

function sameListItem<Key extends keyof Rows & string>(
  previous: ListItem<Rows, Key>,
  next: ListItem<Rows, Key>,
): boolean {
  return (
    previous.type === next.type &&
    previous.key === next.key &&
    previous.width === next.width &&
    previous.height === next.height &&
    rowContent[next.type]?.(previous, next) === true
  );
}

const NO_MATCHES: ReadonlyMap<string, EnvironmentThreadSearchMatch> = new Map();
const labelCollator = new Intl.Collator();

/**
 * apps/mobile's useThreadListSearchMatches: message matches by thread key, ranked as the palette
 * ranks them, with rows already shown keeping their places while slower environments answer.
 */
function useThreadListSearchMatches(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  search: {
    readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
    readonly query: string;
  },
): ReadonlyMap<string, EnvironmentThreadSearchMatch> {
  const [now] = useState(() => Date.now());
  const [shownOrder, setShownOrder] = useState<ShownOrder | null>(null);
  const rankedKeys = useMemo(() => {
    if (search.matches.length === 0) return [];
    const subjectByKey = new Map(
      threads.map((thread) => [
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
        threadSearchSubject(thread, null),
      ]),
    );
    return rankMessageMatches(
      search.matches,
      (match) => subjectByKey.get(threadSearchMatchKey(match)),
      foldSearchQuery(search.query),
      now,
      { picks: false },
    ).map(threadSearchMatchKey);
  }, [now, search.matches, search.query, threads]);
  const order = nextShownOrder(shownOrder, search.query, rankedKeys, Number.POSITIVE_INFINITY);
  if (order !== shownOrder) setShownOrder(order);
  return useMemo(() => {
    if (order.keys.length === 0) return NO_MATCHES;
    const matchByKey = new Map(search.matches.map((match) => [threadSearchMatchKey(match), match]));
    return new Map(
      order.keys.flatMap((key) => {
        const match = matchByKey.get(key);
        return match ? [[key, match] as const] : [];
      }),
    );
  }, [order, search.matches]);
}

/** Takes the grace-expiry version so a memo keyed on it re-observes when a grace ends. */
function observeInbox(
  threads: Parameters<typeof threadListInboxReturns.observe>[0],
  _expiredGraceVersion: number,
) {
  return threadListInboxReturns.observe(threads);
}

const STATUS_SHOW_DELAY_MS = 800;

/**
 * apps/mobile's WorkspaceConnectionStatusProvider: the connection status, once it has lasted
 * long enough that a brief reconnect does not flash it.
 */
function useConnectionStatus() {
  const m = useMessages();
  const presentation = workspaceConnectionStatusPresentation(useAtomValue(workspaceStateAtom), m);
  const hasStatus = presentation !== null;
  const [since, setSince] = useState(() => (hasStatus ? Date.now() : null));
  // oxlint-disable-next-line react/purity -- reads the clock only in the render-phase adjustment that runs when the status appears
  if (hasStatus !== (since !== null)) setSince(hasStatus ? Date.now() : null);
  const effectiveSince = hasStatus ? since : null;
  const shown = useDeadlinePassed(
    effectiveSince === null ? null : effectiveSince + STATUS_SHOW_DELAY_MS,
  );
  return shown ? presentation : null;
}

export function HomeScreen() {
  return (
    <>
      <ChatsContent />
      <ChatsStartupTrace />
    </>
  );
}

function ChatsStartupTrace() {
  const focused = useIsFocused();
  const threadShellSync = useAtomValue(threadShellSyncAtom);
  // This sibling's effect runs after ChatsContent submits its rows.
  useEffect(() => {
    if (!focused) return;
    for (const { environmentId, registration } of threadShellSync.live) {
      markEnvironmentShellSubmitted(environmentId, registration);
    }
    if (threadShellSync.allLive) markLiveThreadShellSubmitted();
  }, [focused, threadShellSync]);
  return null;
}

function ChatsContent() {
  const focused = useIsFocused();
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right", "bottom");
  const stackNavigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const selectedSplitDetail = useSelectedSplitDetail("Chats");
  const selectedThreadKey =
    splitRole === "sidebar" &&
    selectedSplitDetail?.name === "Thread" &&
    typeof selectedSplitDetail.params.environmentId === "string" &&
    typeof selectedSplitDetail.params.threadId === "string"
      ? `${selectedSplitDetail.params.environmentId}:${selectedSplitDetail.params.threadId}`
      : null;
  const shells = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  const launching = useAtomValue(launchingChatsAtom);
  const threads = useMemo(() => withLaunchingThreads(shells, launching), [shells, launching]);
  const allPendingTasks = useAtomValue(pendingTasksAtom);
  const pendingOrder = useAtomValue(pendingThreadOrderAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const workspaceState = useAtomValue(workspaceStateAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const operateScopes = useAtomValue(environmentOperateScopesAtom);
  const preferences = useAtomValue(preferencesAtom);
  const connectionStatus = useConnectionStatus();
  const [query, setQuery] = useState("");
  const searchQuery = query.trim();

  // apps/mobile's list chips: one machine or all, one project group or all, saved across launches.
  const connectedEnvironments = environments.filter(
    (environment) => environment.connectionState === "connected",
  );
  const filterEnvironments = useMemo(
    () =>
      environments
        .filter((environment) => environment.isEnabled)
        .toSorted((left, right) =>
          labelCollator.compare(left.environmentLabel, right.environmentLabel),
        ),
    [environments],
  );
  const savedFilters = preferences.threadListFilters;
  const environmentFilter: EnvironmentId | "all" =
    savedFilters.environmentId !== null &&
    filterEnvironments.some(
      (environment) => environment.environmentId === savedFilters.environmentId,
    )
      ? savedFilters.environmentId
      : "all";
  const projectGroupingMode = preferences.projectGroupingMode;
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects,
          environmentId: environmentFilter === "all" ? null : environmentFilter,
          projectGroupingMode,
        },
        m,
      ),
    [projects, environmentFilter, projectGroupingMode, m],
  );
  const projectOptions = useMemo(
    () =>
      pickableProjectGroups(
        sortHomeProjectScopes({
          scopes: projectScopes,
          threads,
          pendingTasks: [],
          projectSortOrder: "updated_at",
        }),
      ),
    [projectScopes, threads],
  );
  const projectScope = resolveHomeProjectFilterScope(projectScopes, projects, {
    selectedProjectKey: savedFilters.projectKey,
    projectGroupingMode,
  });
  const projectFilter = projectScope?.key ?? "all";
  const projectRefs = projectScope?.projectRefs ?? null;
  const saveFilters = useCallback(
    (patch: Partial<typeof savedFilters>) =>
      void savePreferences({
        threadListFilters: { ...readPreferences().threadListFilters, ...patch },
      }),
    [],
  );
  const { chipGroups, chipsKey } = useMemo(() => {
    const chipGroups = [
      filterGroup(
        m(msg({ context: "filter menu heading" })`Environment`),
        [
          { value: "all" as const, label: m(msg("All environments")) },
          ...filterEnvironments.map((environment) => ({
            value: environment.environmentId,
            label: environment.environmentLabel,
          })),
        ],
        environmentFilter,
        (value) => saveFilters({ environmentId: value === "all" ? null : value }),
      ),
      filterGroup(
        m(msg({ context: "filter menu heading" })`Project`),
        [
          { value: "all", label: m(msg("All projects")) },
          ...projectOptions.map((scope) => ({ value: scope.key, label: scope.title })),
        ],
        projectFilter,
        (value) => saveFilters({ projectKey: value === "all" ? null : value }),
      ),
    ];
    return { chipGroups, chipsKey: JSON.stringify(chipGroups.map((group) => group.items)) };
  }, [environmentFilter, filterEnvironments, m, projectFilter, projectOptions, saveFilters]);

  const searchEnvironmentIds =
    environmentFilter === "all"
      ? connectedEnvironments.map((environment) => environment.environmentId)
      : connectedEnvironments.some((environment) => environment.environmentId === environmentFilter)
        ? [environmentFilter]
        : [];
  const threadSearch = useThreadSearch(
    searchEnvironmentIds,
    query,
    projectRefs === null
      ? {}
      : { projectIdsByEnvironment: groupProjectIdsByEnvironment(projectRefs) },
  );
  const searchMatches = useThreadListSearchMatches(threads, threadSearch);

  const [settledVisibleCount, setSettledVisibleCount] = useState(
    THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  );
  const [selection, setSelection] = useState<ThreadSelectionState>(IDLE_THREAD_SELECTION);
  const settledResetKey = `${environmentFilter}:${projectFilter}:${searchQuery}`;
  const [lastSettledResetKey, setLastSettledResetKey] = useState(settledResetKey);
  if (lastSettledResetKey !== settledResetKey) {
    setLastSettledResetKey(settledResetKey);
    setSettledVisibleCount(THREAD_LIST_V2_SETTLED_INITIAL_COUNT);
    if (selection.active) setSelection(exitThreadSelection());
  }

  const now = useThreadListNow(threads);
  const layoutTime = threadListV2LayoutTime({ threads, now, searchQuery: query });
  const workingShelfEnabled = preferences.workingShelfEnabled;
  // A thread can stop working when the threads change, or when its exit grace expires.
  const inboxVersion = useSyncExternalStore(
    threadListInboxReturns.subscribe,
    threadListInboxReturns.getSnapshot,
  );
  const inbox = useMemo(
    () => observeInbox(workingShelfEnabled ? threads : null, inboxVersion),
    [threads, workingShelfEnabled, inboxVersion],
  );
  const {
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    pinReorderEnvironmentIds,
    activeReorderEnvironmentIds,
  } = listEnvironments;
  const moveAvailability = useMemo(() => {
    const sections = workingShelfEnabled ? (["pinned"] as const) : (["pinned", "active"] as const);
    return new Map(
      sections.flatMap((section) => [
        ...computeThreadMoveAvailability({
          allThreads: threads,
          section,
          reorderableEnvironmentIds:
            section === "pinned" ? pinReorderEnvironmentIds : activeReorderEnvironmentIds,
          pendingOrder,
          ordered: getThreadListV2OrderedSection({
            threads,
            section,
            pendingOrder,
            now: layoutTime,
            settlementEnvironmentIds,
            snoozeEnvironmentIds,
          }),
        }),
      ]),
    );
  }, [
    workingShelfEnabled,
    threads,
    pinReorderEnvironmentIds,
    activeReorderEnvironmentIds,
    pendingOrder,
    layoutTime,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
  ]);
  const {
    threadListWorkingShelfExpanded: workingShelfExpanded,
    threadListSnoozedShelfExpanded: snoozedShelfExpanded,
    threadListSettledShelfExpanded: settledShelfExpanded,
  } = preferences;
  const layout = useMemo(
    () =>
      buildThreadListV2Items({
        pendingOrder,
        threads: threads.filter((thread) => thread.archivedAt === null),
        environmentId: environmentFilter === "all" ? null : environmentFilter,
        projectRefs,
        searchQuery: query,
        matchedThreadKeys: new Set(searchMatches.keys()),
        settlementEnvironmentIds,
        snoozeEnvironmentIds,
        settledLimit: settledVisibleCount,
        now: layoutTime,
        workingShelfEnabled,
        workingShelfExpanded,
        inboxReturnAt: inbox.returnedAt,
        isWorking: inbox.isWorking,
        snoozedShelfExpanded,
        settledShelfExpanded,
      }),
    [
      pendingOrder,
      threads,
      environmentFilter,
      projectRefs,
      query,
      searchMatches,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      settledVisibleCount,
      layoutTime,
      workingShelfEnabled,
      workingShelfExpanded,
      inbox,
      snoozedShelfExpanded,
      settledShelfExpanded,
    ],
  );
  const pendingTasks = useMemo(() => {
    const scopedProjectKeys =
      projectRefs === null
        ? null
        : new Set(projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`));
    const foldedQuery = searchQuery.toLocaleLowerCase();
    return allPendingTasks.filter(
      (task) =>
        (environmentFilter === "all" || task.environmentId === environmentFilter) &&
        (scopedProjectKeys === null ||
          scopedProjectKeys.has(`${task.environmentId}:${task.projectId}`)) &&
        (foldedQuery === "" || task.title.toLocaleLowerCase().includes(foldedQuery)),
    );
  }, [allPendingTasks, environmentFilter, projectRefs, searchQuery]);
  const snoozeLabelNow = `${now.slice(0, 16)}:00.000Z`;
  const items = useMemo(
    () =>
      buildThreadListV2ListItems({
        items: layout.items,
        pendingTasks,
        workingCount: layout.workingCount,
        workingShelfExpanded,
        workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
        snoozedCount: layout.snoozedCount,
        snoozedShelfExpanded,
        snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
        settledCount: layout.settledCount,
        settledShelfExpanded,
        settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
        snoozeLabelNow,
        snoozeEnvironmentIds,
        moveAvailability,
        resolve: m,
      }),
    [
      layout,
      pendingTasks,
      workingShelfExpanded,
      snoozedShelfExpanded,
      settledShelfExpanded,
      snoozeLabelNow,
      snoozeEnvironmentIds,
      moveAvailability,
      m,
    ],
  );

  const visibleThreads = useMemo(
    () => items.flatMap((item) => (item.type === "v2-thread" ? [item.item.thread] : [])),
    [items],
  );
  const visibleKeys = useMemo(() => visibleThreads.map(threadSelectionKey), [visibleThreads]);
  const effectiveSelection = useMemo(
    () => pruneThreadSelection(selection, new Set(visibleKeys)),
    [selection, visibleKeys],
  );
  const selectionMode = effectiveSelection.active;
  const selectedThreadKeys = effectiveSelection.active ? effectiveSelection.selectedKeys : null;
  const selectedThreads = useMemo(
    () =>
      selectedThreadKeys === null
        ? []
        : visibleThreads.filter((thread) => selectedThreadKeys.has(threadSelectionKey(thread))),
    [selectedThreadKeys, visibleThreads],
  );
  const allVisibleSelected = areAllVisibleThreadsSelected(effectiveSelection, visibleKeys);
  const bulkPlan = useMemo(
    () =>
      resolveBulkThreadActions({
        threads: selectedThreads,
        now,
        settlementEnvironmentIds,
        snoozeEnvironmentIds,
        pinningEnvironmentIds: listEnvironments.pinningEnvironmentIds,
        titleRegenerationEnvironmentIds: listEnvironments.titleRegenerationEnvironmentIds,
        canOperateEnvironment: (environmentId) =>
          operateScopes.get(environmentId)?.canOperate ?? false,
        isTriageAllowed: (environmentId) => {
          const scope = operateScopes.get(environmentId);
          return scope === undefined ? true : !scope.denied;
        },
      }),
    [
      selectedThreads,
      now,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      listEnvironments.pinningEnvironmentIds,
      listEnvironments.titleRegenerationEnvironmentIds,
      operateScopes,
    ],
  );
  const startMultiSelect = useCallback((thread?: EnvironmentThreadShell) => {
    impactHaptic();
    setSelection(
      enterThreadSelection(thread === undefined ? undefined : threadSelectionKey(thread)),
    );
  }, []);
  const toggleMultiSelect = useCallback((thread: EnvironmentThreadShell) => {
    impactHaptic();
    setSelection((current) => toggleThreadSelection(current, threadSelectionKey(thread)));
  }, []);
  const cancelSelection = useCallback(() => {
    setSelection(exitThreadSelection());
  }, []);
  const toggleSelectAll = useCallback(() => {
    impactHaptic();
    setSelection((current) => toggleSelectAllThreads(current, visibleKeys));
  }, [visibleKeys]);

  const hasVisibleThreads = visibleThreads.length > 0;
  const { rowChips, rowChipsKey } = useMemo(() => {
    const groups: ReadonlyArray<FilterGroup | ChipButton> = hasVisibleThreads
      ? [
          ...chipGroups,
          {
            id: "select-threads",
            label: m(msg({ context: "verb, enters multi-select mode for threads" })`Select`),
            icon: "checkmark.circle",
            active: selectionMode,
            onPress: selectionMode ? cancelSelection : () => startMultiSelect(),
          },
        ]
      : chipGroups;
    return {
      rowChips: groups,
      rowChipsKey: `${chipsKey}:select=${hasVisibleThreads ? (selectionMode ? "on" : "off") : "none"}`,
    };
  }, [
    chipGroups,
    chipsKey,
    hasVisibleThreads,
    m,
    selectionMode,
    cancelSelection,
    startMultiSelect,
  ]);

  const labelByEnvironmentId = useMemo(
    () => new Map(environments.map((entry) => [entry.environmentId, entry.environmentLabel])),
    [environments],
  );
  const projectByKey = useMemo(
    () => new Map(projects.map((project) => [`${project.environmentId}:${project.id}`, project])),
    [projects],
  );
  const environmentCount = environments.length;
  const rowSearchQuery = threadSearch.query;
  const providersByEnvironmentId = listEnvironments.providersByEnvironmentId;
  // One resolver per provider list, so rows keep equal contexts until the providers change.
  const resolveProviderInstance = useMemo(
    () => createThreadRowProviderInstanceResolver(providersByEnvironmentId),
    [providersByEnvironmentId],
  );
  const threadRowLayout = useMemo(
    () =>
      withoutSidebarRowItem(
        resolveSidebarRowLayout(preferences.threadRowLayout, MOBILE_DEFAULT_STORED_LAYOUT),
        "terminals",
      ),
    [preferences.threadRowLayout],
  );
  const contextFor = useCallback(
    (item: ThreadListV2ThreadListItem): ThreadRowContext => {
      const { thread, pinned } = item.item;
      const environmentId = thread.environmentId;
      const matchKey = threadSearchMatchKey({ environmentId, threadId: thread.id });
      const operate = operateScopes.get(environmentId);
      return {
        project: projectByKey.get(`${environmentId}:${thread.projectId}`) ?? null,
        canOperate: operate?.canOperate ?? false,
        operateDenied: operate?.denied ?? false,
        // Only rows from several environments name theirs.
        environmentLabel:
          environmentCount > 1 ? (labelByEnvironmentId.get(environmentId) ?? null) : null,
        machine: listEnvironments.machineByEnvironmentId.get(environmentId),
        providers: listEnvironments.providersByEnvironmentId.get(environmentId),
        providerInstance: resolveProviderInstance(thread),
        settlementSupported: settlementEnvironmentIds.has(environmentId),
        snoozeSupported: snoozeEnvironmentIds.has(environmentId),
        snoozePresets: listEnvironments.snoozePresetsByEnvironmentId.get(environmentId),
        pinningSupported: listEnvironments.pinningEnvironmentIds.has(environmentId),
        autoSettleOptOutSupported:
          listEnvironments.autoSettleOptOutEnvironmentIds.has(environmentId),
        titleRegenerationSupported:
          listEnvironments.titleRegenerationEnvironmentIds.has(environmentId),
        reorderSupported: pinned
          ? pinReorderEnvironmentIds.has(environmentId)
          : !workingShelfEnabled && activeReorderEnvironmentIds.has(environmentId),
        // Only rows listed for their messages show one.
        searchMatch: layout.contentOnlyThreadKeys.has(matchKey)
          ? searchMatches.get(matchKey)
          : undefined,
        searchQuery: rowSearchQuery,
        rowLayout: threadRowLayout,
        selected: selectedThreadKey === `${environmentId}:${thread.id}`,
        selectionMode,
        multiSelected: selectedThreadKeys?.has(`${environmentId}:${thread.id}`) ?? false,
        onStartMultiSelect: startMultiSelect,
        onToggleMultiSelect: toggleMultiSelect,
      };
    },
    [
      projectByKey,
      operateScopes,
      environmentCount,
      labelByEnvironmentId,
      listEnvironments,
      resolveProviderInstance,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      pinReorderEnvironmentIds,
      workingShelfEnabled,
      activeReorderEnvironmentIds,
      layout.contentOnlyThreadKeys,
      searchMatches,
      rowSearchQuery,
      threadRowLayout,
      selectedThreadKey,
      selectionMode,
      selectedThreadKeys,
      startMultiSelect,
      toggleMultiSelect,
    ],
  );
  const toggleShelf = useCallback((kind: ShelfKind) => {
    const key = SHELF_PREFERENCE[kind];
    void savePreferences({ [key]: !readPreferences()[key] });
  }, []);
  const showMoreSettled = useCallback(
    () => setSettledVisibleCount((count) => count + THREAD_LIST_V2_SETTLED_PAGE_COUNT),
    [],
  );

  const selectedEnvironmentLabel =
    environmentFilter === "all" ? null : (labelByEnvironmentId.get(environmentFilter) ?? null);
  const listEmpty =
    searchQuery !== "" && threadSearch.isPending
      ? {
          title: m(msg("Searching thread messages…")),
          detail: m(msg`Looking for "${{ query: searchQuery }}" in messages.`),
        }
      : searchQuery !== "" && threadSearch.failed
        ? {
            title: m(msg("Search failed")),
            detail: m(
              msg`Couldn't search messages for "${{ query: searchQuery }}". Change the search to try again.`,
            ),
          }
        : searchQuery !== ""
          ? {
              title: m(msg("No results")),
              detail: m(msg`No threads matching "${{ query: searchQuery }}".`),
            }
          : projectScope !== null
            ? {
                title: m(msg`No threads in ${{ name: projectScope.title }}`),
                detail: m(msg("Choose another project or create a new task.")),
              }
            : environmentFilter !== "all"
              ? {
                  title:
                    selectedEnvironmentLabel === null
                      ? m(msg("No threads in this environment"))
                      : m(msg`No threads in ${{ name: selectedEnvironmentLabel }}`),
                  detail: m(msg("Choose another environment or create a new task.")),
                }
              : {
                  title: m(msg("No threads yet")),
                  detail: m(msg("Create a task to start a new coding session.")),
                };

  const [rows] = useState(() => createListDataSource<Rows>({ isContentEqualByType: rowContent }));
  const [noticeClearance, setNoticeClearance] = useState(0);
  const listBottomPadding = Math.max(
    noticeClearance,
    Platform.OS === "android" ? insets.bottom + 88 : 16,
  );
  const chatsList = useMemo(
    () => (
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={72}
        contentPadding={{
          left: insets.left,
          right: insets.right,
          top: 0,
          bottom: listBottomPadding,
        }}
        layout={{ flex: 1 }}
      />
    ),
    [rows, insets.left, insets.right, listBottomPadding],
  );

  const hasAnyThreads =
    threads.some((thread) => thread.archivedAt === null) ||
    allPendingTasks.length > 0 ||
    layout.settledCount > 0;

  const { title: emptyTitle, detail: emptyDetail } = listEmpty;
  const hiddenSettledCount = layout.hiddenSettledCount;
  const machineByEnvironmentId = listEnvironments.machineByEnvironmentId;

  // Chats stays mounted under a thread. Submit rows only when Chats is visible.
  useEffect(() => {
    if (!focused || !hasAnyThreads) return;
    // Android keeps Environment/Project filters in the header's funnel menu like apps/mobile.
    const chips =
      Platform.OS !== "android" && environmentCount > 0
        ? [{ type: "chips" as const, key: `chips:${rowChipsKey}`, data: { groups: rowChips } }]
        : [];
    const listRows: ListItem<Rows>[] = [];
    let includesThread = false;
    for (const entry of items) {
      if (entry.type === "v2-thread") {
        includesThread = true;
        listRows.push({
          type: entry.item.variant === "slim" ? "threadSlim" : "thread",
          key: entry.key,
          data: { item: entry, context: contextFor(entry) },
        });
      } else if (entry.type === "v2-pending") {
        const environmentId = entry.pendingTask.environmentId;
        listRows.push({
          type: "pending",
          key: entry.key,
          data: {
            task: entry.pendingTask,
            showDivider: entry.showPendingDivider,
            environmentLabel:
              environmentCount > 1 ? (labelByEnvironmentId.get(environmentId) ?? null) : null,
            machine: machineByEnvironmentId.get(environmentId),
          },
        });
      } else {
        const kind: ShelfKind =
          entry.type === "v2-working-shelf"
            ? "working"
            : entry.type === "v2-snoozed-shelf"
              ? "snoozed"
              : "settled";
        listRows.push({
          type: "shelf",
          key: entry.key,
          data: {
            kind,
            count: entry.count,
            expanded: entry.expanded,
            onToggle: () => toggleShelf(kind),
          },
        });
      }
    }
    if (listRows.length === 0)
      listRows.push({
        type: "empty",
        key: "empty",
        data: { title: emptyTitle, detail: emptyDetail },
      });
    if (settledShelfExpanded && hiddenSettledCount > 0) {
      listRows.push({
        type: "showMore",
        key: "show-more",
        data: { hiddenCount: hiddenSettledCount, onPress: showMoreSettled },
      });
    }
    const next = [...chips, ...listRows];
    // Retained row versions still incur a native snapshot apply when the source publishes.
    const changed =
      rows.itemCount !== next.length ||
      next.some((item, index) => !sameListItem(rows.getItem(index), item));
    if (!changed) {
      if (includesThread) markFirstThreadRowsSubmitted();
      return;
    }
    if (rows.itemCount > 0 && isListScrolling()) {
      let cancelled = false;
      void waitForScrollIdle().then(() => {
        if (cancelled) return;
        rows.replaceData(next);
        if (includesThread) markFirstThreadRowsSubmitted();
      });
      return () => {
        cancelled = true;
      };
    }
    rows.replaceData(next);
    if (includesThread) markFirstThreadRowsSubmitted();
  }, [
    focused,
    hasAnyThreads,
    environmentCount,
    rowChipsKey,
    rowChips,
    items,
    contextFor,
    labelByEnvironmentId,
    machineByEnvironmentId,
    toggleShelf,
    emptyTitle,
    emptyDetail,
    settledShelfExpanded,
    hiddenSettledCount,
    showMoreSettled,
    rows,
  ]);

  const openEnvironments = () =>
    openAppLink({ kind: "settings", screen: { name: "Environments" } });
  const openAddEnvironment = () =>
    openAppLink({ kind: "settings", screen: { name: "AddEnvironment" } });
  const emptyState = deriveHomeEmptyState(workspaceState, projects.length, m);
  const splitExpanded = useIsSplitExpanded();
  const inSidebar = splitRole === "sidebar" && splitExpanded;

  useHardwareKeyboardCommand(THREAD_JUMP_KEYBINDING_COMMANDS, (command) => {
    let index = threadJumpIndex(command);
    if (index < 0) return false;
    for (const entry of items) {
      if (entry.type !== "v2-thread") continue;
      if (index-- === 0) {
        openAppLink({
          kind: "thread",
          environmentId: entry.item.thread.environmentId,
          threadId: entry.item.thread.id,
        });
        return true;
      }
    }
    return false;
  });

  useHardwareKeyboardCommand("cycleHost", () => {
    const next = nextEnvironmentId(
      filterEnvironments,
      environmentFilter === "all" ? null : environmentFilter,
    );
    if (next === null) return false;
    saveFilters({ environmentId: next, projectKey: null });
    return true;
  });

  useHardwareKeyboardCommand("back", () => {
    if (!selectionMode) return false;
    cancelSelection();
    return true;
  });

  const snoozeEnvironmentId = bulkPlan.snooze[0]?.environmentId;
  const snoozePresetSettings =
    snoozeEnvironmentId === undefined
      ? undefined
      : listEnvironments.snoozePresetsByEnvironmentId.get(snoozeEnvironmentId);

  const handleBulkSettle = () => {
    if (bulkPlan.settle.length === 0) return;
    cancelSelection();
    void Actions.settleThreads(bulkPlan.settle);
  };
  const handleBulkUnsettle = () => {
    if (bulkPlan.unsettle.length === 0) return;
    cancelSelection();
    void Actions.unsettleThreads(bulkPlan.unsettle);
  };
  const handleBulkSnooze = (snoozedUntil: string) => {
    if (bulkPlan.snooze.length === 0) return;
    cancelSelection();
    void Actions.snoozeThreads(bulkPlan.snooze, snoozedUntil);
  };
  const handleBulkUnsnooze = () => {
    if (bulkPlan.unsnooze.length === 0) return;
    cancelSelection();
    void Actions.unsnoozeThreads(bulkPlan.unsnooze);
  };
  const handleBulkPin = () => {
    if (bulkPlan.pin.length === 0) return;
    cancelSelection();
    void Actions.pinThreads(bulkPlan.pin);
  };
  const handleBulkUnpin = () => {
    if (bulkPlan.unpin.length === 0) return;
    cancelSelection();
    void Actions.unpinThreads(bulkPlan.unpin);
  };
  const handleBulkRegenerateTitles = () => {
    if (bulkPlan.regenerateTitle.length === 0) return;
    cancelSelection();
    void Actions.regenerateThreadTitles(bulkPlan.regenerateTitle);
  };
  const handleBulkMarkUnread = () => {
    if (bulkPlan.markUnread.length === 0) return;
    cancelSelection();
    void Actions.markThreadsUnread(bulkPlan.markUnread);
  };
  const handleBulkArchive = () => {
    if (bulkPlan.archive.length === 0) return;
    cancelSelection();
    void Actions.archiveThreads(bulkPlan.archive);
  };
  const handleBulkDelete = () => {
    if (bulkPlan.delete.length === 0) return;
    void Actions.confirmDeleteThreads(bulkPlan.delete).then((deletedKeys) => {
      if (deletedKeys.size === 0) return;
      setSelection((current) => removeSelectedThreadKeys(current, deletedKeys));
    });
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: inSidebar ? theme.drawer : theme.screen }}>
      <NavigationBar
        title={{
          text: "T3 Code",
          brand: true,
          ...(connectionStatus === null
            ? {}
            : {
                status: {
                  label: connectionStatus.label,
                  progress: connectionStatus.showsProgress,
                  onPress: openEnvironments,
                },
              }),
        }}
        search={{
          placeholder: m(msg("Search threads")),
          onChange: setQuery,
        }}
        {...(Platform.OS === "android" && environmentCount > 0
          ? { filters: filterMenu(chipGroups) }
          : {})}
        {...(Platform.OS === "android" && hasVisibleThreads && !selectionMode
          ? {
              actions: {
                items: [
                  {
                    id: "select-threads",
                    title: m(msg("Select threads")),
                    systemImage: "checkmark.circle",
                  },
                ],
                onSelect: (id: string) => {
                  if (id === "select-threads") startMultiSelect();
                },
              },
            }
          : {})}
        railCompose
      />
      {hasAnyThreads ? (
        chatsList
      ) : (
        <HomeEmptyState
          title={emptyState.title}
          detail={emptyState.detail}
          loading={emptyState.loading}
          {...(emptyState.showsAddEnvironment
            ? { action: { label: m(msg("Add environment")), onPress: openAddEnvironment } }
            : {})}
        />
      )}
      {selectionMode ? (
        <ThreadListSelectionBar
          plan={bulkPlan}
          selectedCount={selectedThreads.length}
          visibleCount={visibleThreads.length}
          allVisibleSelected={allVisibleSelected}
          now={now}
          snoozePresetSettings={snoozePresetSettings}
          onCancel={cancelSelection}
          onToggleSelectAll={toggleSelectAll}
          onSettle={handleBulkSettle}
          onUnsettle={handleBulkUnsettle}
          onSnooze={handleBulkSnooze}
          onUnsnooze={handleBulkUnsnooze}
          onPin={handleBulkPin}
          onUnpin={handleBulkUnpin}
          onRegenerateTitles={handleBulkRegenerateTitles}
          onMarkUnread={handleBulkMarkUnread}
          onArchive={handleBulkArchive}
          onDelete={handleBulkDelete}
          onClearanceChange={setNoticeClearance}
        />
      ) : (
        <HostPressurePill
          onClearanceChange={setNoticeClearance}
          onOpenThread={(target) =>
            selectSplitDetail<DetailRoutes, "Thread">(stackNavigation, splitRole, "Thread", {
              environmentId: target.environmentId,
              threadId: target.threadId,
              title: target.title ?? "",
              subtitle: "",
            })
          }
        />
      )}
    </View>
  );
}
