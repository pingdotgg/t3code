import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  buildThreadListItems,
  buildThreadListRowItems,
  getThreadListOrderedSection,
  resolveOlderSettledScopes,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  threadGroupHeadingsEqual,
  threadListInboxReturns,
  threadListLayoutTime,
  type ProjectFolderDot,
  type ThreadListGroupHeading,
  type ThreadListProjectFolders,
  type ThreadListSettledProjectFolderInput,
  type ThreadListThreadRow,
} from "@t3tools/client-runtime/state/thread-list";
import { OLDER_SETTLED_PAGE_SIZE } from "@t3tools/client-runtime/state/threads";
import { toggleThreadGroupCollapse } from "@t3tools/client-runtime/state/thread-groups";
import { computeThreadMoveAvailability } from "@t3tools/client-runtime/state/thread-order";
import {
  areAllVisibleThreadsSelected,
  beginThreadSelectionDelete,
  enterThreadSelection,
  exitThreadSelection,
  finishThreadSelectionDelete,
  IDLE_THREAD_SELECTION,
  pruneThreadSelection,
  resolveBulkThreadActions,
  threadSelectionKey,
  toggleSelectAllThreads,
  toggleThreadSelection,
  type ThreadSelectionState,
} from "@t3tools/client-runtime/state/thread-selection";
import {
  filterSearchableThreads,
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
  buildBoringProjectFolderScopes,
  buildHomeProjectScopes,
  homeProjectIconFallbacksByKey,
  resolveHomeProjectFilterScope,
  resolveProjectFolderNewThreadProject,
  sortHomeProjectScopes,
  toProjectFolderGroups,
  type HomeProjectScope,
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
  type ProjectId,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { msg } from "gt-i18n";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Platform } from "nitro-ui-core";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import {
  createListDataSource,
  List,
  type ListDataSource,
  type ListDataSourceConfig,
  type ListItem,
  type ListRenderers,
  type ViewRef,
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
import { beginNewChat, selectNewChatProject } from "../../state/newChat.ts";
import {
  showMoreOlderSettled,
  useOlderSettledFolderShelves,
  useOlderSettledFolderShelvesGrowth,
  useOlderSettledShelf,
  useOlderSettledShelfGrowth,
} from "../../state/olderSettledShelf.ts";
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
import {
  environmentProjects,
  environmentThreadShells,
  steadyNavigationThreadShellsAtom,
  staleThreadRowEnvironmentIdsAtom,
  syncingThreadsEnvironmentIdsAtom,
  useSidebarRowThreadKey,
  useThreadListOnScreen,
} from "../../state/threads.ts";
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
import {
  openAppLink,
  openNewChatWithDraft,
  useSelectedSplitDetail,
} from "../../navigation/rootNavigation.ts";
import { selectSplitDetail, useIsSplitExpanded, useSplitRole } from "../../navigation/splitView.ts";
import {
  type HardwareKeyboardCommand,
  nextEnvironmentId,
  threadJumpIndex,
  useHardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands.ts";
import { PendingTaskRow } from "./PendingTaskRow.tsx";
import { useScreenSize } from "../thread/embedWidth.ts";
import {
  HomeEmptyState,
  ListEmptyCard,
  ProjectFolderHeader,
  ProjectFolderMoreRow,
  SHELF_MIN_HEIGHT,
  ShelfHeader,
  ShowMoreRow,
  ThreadGroupHeader,
} from "./ThreadListParts.tsx";
import {
  rememberActiveThreadSearch,
  rememberThreadSearch,
  setActiveThreadSearch,
} from "./threadSearchHistory.ts";
import {
  ENVIRONMENT_MACHINE_SYMBOLS,
  sameProjects,
  ThreadListRow,
  threadRowsEqual,
  type ThreadRowContext,
  type ThreadRowData,
} from "./ThreadListRow.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";

type ShelfKind = "working" | "snoozed" | "settled";

const SELECTION_DISMISS_COMMANDS: ReadonlyArray<HardwareKeyboardCommand> = [
  "back",
  "paletteDismiss",
];
const NO_HARDWARE_COMMANDS: ReadonlyArray<HardwareKeyboardCommand> = [];

// Card and slim rows are different view trees; separate cell types let UIKit reuse a cell that
// already holds the right one, so React updates it instead of rebuilding it mid-scroll.
type Rows = {
  shelfGap: null;
  chips: { readonly groups: ReadonlyArray<FilterGroup | ChipButton> };
  group: {
    readonly heading: ThreadListGroupHeading;
    readonly sharedWakeLabelText: string | undefined;
    readonly canEdit: boolean;
    readonly sidebarPane: boolean;
    readonly onToggle: () => void;
  };
  thread: ThreadRowData;
  threadGroup: ThreadRowData;
  threadSlim: ThreadRowData;
  pending: {
    readonly task: PendingTask;
    readonly showDivider: boolean;
    readonly environmentLabel: string | null;
    readonly machine: EnvironmentMachineKind | undefined;
    readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
    readonly sidebarPane: boolean;
  };
  projectFolder: {
    readonly scope: HomeProjectScope;
    readonly collapsed: boolean;
    readonly hiddenCount: number;
    readonly dot: ProjectFolderDot | null;
    readonly newThreadProjectKey?: string;
    readonly sidebarPane: boolean;
    readonly onToggle: () => void;
    readonly onNewThread?: () => void;
  };
  projectFolderMore: {
    readonly hiddenCount: number;
    readonly onPress: () => void;
    readonly sidebarPane: boolean;
  };
  shelf: {
    readonly kind: ShelfKind;
    readonly count: number;
    readonly expanded: boolean;
    readonly onToggle: () => void;
    readonly sidebarPane: boolean;
  };
  showMore: {
    readonly hiddenCount: number;
    readonly state: "loading" | "failed" | undefined;
    readonly indented?: boolean;
    readonly onPress: () => void;
    readonly sidebarPane: boolean;
  };
  empty: { readonly title: string; readonly detail: string };
};

const SHELF_PREFERENCE = {
  working: "threadListWorkingShelfExpanded",
  snoozed: "threadListSnoozedShelfExpanded",
  settled: "threadListSettledShelfExpanded",
} as const;

const chatRenderers: ListRenderers<Rows> = {
  shelfGap: ({ item }) => <View layout={{ height: item.height }} />,
  chips: ({ item }) => <MenuChips groups={item.data.groups} inset={20} />,
  group: ({ item }) => <ThreadGroupHeader {...item.data} />,
  thread: ({ item }) => <ThreadListRow {...item.data} />,
  threadGroup: ({ item }) => <ThreadListRow {...item.data} />,
  threadSlim: ({ item }) => <ThreadListRow {...item.data} />,
  pending: ({ item }) => (
    <PendingTaskRow
      task={item.data.task}
      showDivider={item.data.showDivider}
      environmentLabel={item.data.environmentLabel}
      machine={item.data.machine}
      projectIconFallbacks={item.data.projectIconFallbacks}
      sidebarPane={item.data.sidebarPane}
    />
  ),
  projectFolder: ({ item }) => {
    const { newThreadProjectKey: _, ...headerProps } = item.data;
    return <ProjectFolderHeader {...headerProps} />;
  },
  projectFolderMore: ({ item }) => <ProjectFolderMoreRow {...item.data} />,
  shelf: ({ item }) => (
    <ShelfHeader
      kind={item.data.kind}
      count={item.data.count}
      expanded={item.data.expanded}
      onToggle={item.data.onToggle}
      sidebarPane={item.data.sidebarPane}
    />
  ),
  showMore: ({ item }) => (
    <ShowMoreRow
      hiddenCount={item.data.hiddenCount}
      state={item.data.state}
      indented={item.data.indented}
      onPress={item.data.onPress}
      sidebarPane={item.data.sidebarPane}
    />
  ),
  empty: ({ item }) => <ListEmptyCard title={item.data.title} detail={item.data.detail} />,
};

// Keep every thread in its own native cell so inserts above the viewport preserve the
// visible thread. Only lists that could fit need to measure their remaining space.
function measureChatRows(
  rows: ListDataSource<Rows>,
  viewport: number,
  setGap: (height: number) => void,
) {
  const views = new Map<string, ViewRef>();
  let frame: number | undefined;
  function measure() {
    frame = undefined;
    let remaining = viewport;
    for (let i = 0; i < rows.itemCount; i++) {
      const item = rows.getItem(i);
      if (item.type === "shelfGap") continue;
      const height = views.get(item.key)?.getFrame().height;
      if (!height) {
        remaining = 0;
        break;
      }
      remaining -= height;
    }
    setGap(Math.max(0, Math.floor(remaining)));
  }
  function schedule() {
    frame ??= requestAnimationFrame(measure);
  }
  function measured<K extends keyof Rows>(type: K) {
    return ({ item, index }: { item: ListItem<Rows, K>; index: number }) => (
      <View
        ref={(view) => {
          if (view === null) return;
          views.set(item.key, view);
          schedule();
          return () => {
            if (views.get(item.key) === view) views.delete(item.key);
          };
        }}
      >
        {chatRenderers[type]({ item, index })}
      </View>
    );
  }
  const renderers: ListRenderers<Rows> = {
    ...chatRenderers,
    chips: measured("chips"),
    group: measured("group"),
    thread: measured("thread"),
    threadGroup: measured("threadGroup"),
    threadSlim: measured("threadSlim"),
    pending: measured("pending"),
    projectFolder: measured("projectFolder"),
    projectFolderMore: measured("projectFolderMore"),
    shelf: measured("shelf"),
    showMore: measured("showMore"),
  };
  function subscribe() {
    const unsubscribe = rows.subscribe(schedule);
    schedule();
    return () => {
      unsubscribe();
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    };
  }
  return { renderers, subscribe };
}

const sameThreadRow = (left: { data: ThreadRowData }, right: { data: ThreadRowData }) =>
  threadRowsEqual(left.data, right.data);

function threadRowCellType(
  item: ThreadListThreadRow["item"],
): "thread" | "threadGroup" | "threadSlim" {
  if (item.outline !== undefined) return "threadGroup";
  return item.variant === "slim" ? "threadSlim" : "thread";
}

const rowContent: NonNullable<ListDataSourceConfig<Rows>["isContentEqualByType"]> = {
  shelfGap: () => true,
  chips: (left, right) => left.key === right.key,
  group: (left, right) =>
    threadGroupHeadingsEqual(left.data.heading, right.data.heading) &&
    left.data.sharedWakeLabelText === right.data.sharedWakeLabelText &&
    left.data.canEdit === right.data.canEdit &&
    left.data.sidebarPane === right.data.sidebarPane,
  thread: sameThreadRow,
  threadGroup: sameThreadRow,
  threadSlim: sameThreadRow,
  pending: (left, right) =>
    left.data.task === right.data.task &&
    left.data.showDivider === right.data.showDivider &&
    left.data.environmentLabel === right.data.environmentLabel &&
    left.data.machine === right.data.machine &&
    left.data.sidebarPane === right.data.sidebarPane &&
    sameProjects(left.data.projectIconFallbacks, right.data.projectIconFallbacks),
  projectFolder: (left, right) =>
    left.data.scope.key === right.data.scope.key &&
    left.data.scope.title === right.data.scope.title &&
    left.data.scope.representative === right.data.scope.representative &&
    sameProjects(left.data.scope.projects, right.data.scope.projects) &&
    left.data.collapsed === right.data.collapsed &&
    left.data.hiddenCount === right.data.hiddenCount &&
    left.data.dot === right.data.dot &&
    left.data.newThreadProjectKey === right.data.newThreadProjectKey &&
    left.data.sidebarPane === right.data.sidebarPane,
  projectFolderMore: (left, right) =>
    left.data.hiddenCount === right.data.hiddenCount &&
    left.data.sidebarPane === right.data.sidebarPane,
  shelf: (left, right) =>
    left.data.count === right.data.count &&
    left.data.expanded === right.data.expanded &&
    left.data.sidebarPane === right.data.sidebarPane,
  showMore: (left, right) =>
    left.data.hiddenCount === right.data.hiddenCount &&
    left.data.state === right.data.state &&
    left.data.indented === right.data.indented &&
    left.data.sidebarPane === right.data.sidebarPane,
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
const NO_PROJECT_TITLES: ReadonlyMap<string, string> = new Map();
const labelCollator = new Intl.Collator();

/**
 * apps/mobile's useThreadListSearchMatches: the server's message matches by thread key, ranked as
 * the palette ranks them. Rows keep their places once the search settles, so a slow environment's
 * answer lands below them. The map keeps its identity while nothing changes: every row reads it.
 */
function useThreadListSearchMatches(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly projectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly query: string;
  readonly projectTitleByKey: ReadonlyMap<string, string>;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string> | undefined;
}) {
  const { threads, projectRefs, projectTitleByKey, environmentLabelById } = input;
  const [now] = useState(() => Date.now());
  const [shownOrder, setShownOrder] = useState<ShownOrder | null>(null);
  const scope = useMemo(
    () =>
      projectRefs === null
        ? {}
        : { projectIdsByEnvironment: groupProjectIdsByEnvironment(projectRefs) },
    [projectRefs],
  );
  const search = useThreadSearch(input.environmentIds, input.query, scope);
  const rankedKeys = useMemo(() => {
    if (search.matches.length === 0) return [];
    const subjectByKey = new Map(
      filterSearchableThreads(threads).map((thread) => [
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
        threadSearchSubject(
          thread,
          projectTitleByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null,
          environmentLabelById?.get(thread.environmentId) ?? null,
        ),
      ]),
    );
    return rankMessageMatches(
      search.matches,
      (match) => subjectByKey.get(threadSearchMatchKey(match)),
      foldSearchQuery(search.query),
      now,
      { picks: false },
    ).map(threadSearchMatchKey);
  }, [environmentLabelById, now, projectTitleByKey, search.matches, search.query, threads]);
  const order = nextShownOrder(shownOrder, search.query, rankedKeys, Number.POSITIVE_INFINITY, {
    locked: search.isSettled,
  });
  if (order !== shownOrder) setShownOrder(order);
  const searchMatches = useMemo(() => {
    if (order.keys.length === 0) return NO_MATCHES;
    const matchByKey = new Map(search.matches.map((match) => [threadSearchMatchKey(match), match]));
    return new Map(
      order.keys.flatMap((key) => {
        const match = matchByKey.get(key);
        return match ? [[key, match] as const] : [];
      }),
    );
  }, [order, search.matches]);
  return { search, searchMatches };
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
  // The syncing set is already delayed, so it shows without the delay below.
  const syncingRows = useAtomValue(syncingThreadsEnvironmentIdsAtom).size > 0;
  const presentation = workspaceConnectionStatusPresentation(
    useAtomValue(workspaceStateAtom),
    m,
    syncingRows,
  );
  const hasStatus = presentation !== null;
  const [since, setSince] = useState(() => (hasStatus ? Date.now() : null));
  // oxlint-disable-next-line react/purity -- reads the clock only in the render-phase adjustment that runs when the status appears
  if (hasStatus !== (since !== null)) setSince(hasStatus ? Date.now() : null);
  const effectiveSince = hasStatus ? since : null;
  const shown = useDeadlinePassed(
    effectiveSince === null ? null : effectiveSince + STATUS_SHOW_DELAY_MS,
  );
  return shown || presentation?.syncing === true ? presentation : null;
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
  useLayoutEffect(() => {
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
  const insets = useSafeArea("left", "right", "top", "bottom");
  const { height, width } = useScreenSize();
  const stackNavigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const splitExpanded = useIsSplitExpanded();
  const inSidebar = splitRole === "sidebar" && splitExpanded;
  const selectedSplitDetail = useSelectedSplitDetail("Chats");
  const openSplitThreadKey =
    splitRole === "sidebar" &&
    selectedSplitDetail?.name === "Thread" &&
    typeof selectedSplitDetail.params.environmentId === "string" &&
    typeof selectedSplitDetail.params.threadId === "string"
      ? `${selectedSplitDetail.params.environmentId}:${selectedSplitDetail.params.threadId}`
      : null;
  const selectedThreadKey = useSidebarRowThreadKey(openSplitThreadKey);
  const [query, setQuery] = useState("");
  const searchQuery = query.trim();
  const searching = searchQuery !== "";
  // Results read live rows, so the held list is off screen and catches up meanwhile.
  useThreadListOnScreen(focused && !searching);
  const shells = useAtomValue(
    searching
      ? environmentThreadShells.liveNavigationThreadShellsAtom
      : steadyNavigationThreadShellsAtom,
  );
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
  // The native field cannot be filled from here, so a recalled search shows as a chip instead.
  const [recalledQuery, setRecalledQuery] = useState<string | null>(null);
  const changeQuery = useCallback((text: string, recalled = false) => {
    setActiveThreadSearch(text);
    setQuery(text);
    setRecalledQuery(recalled ? text : null);
  }, []);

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
  const searchHistory = preferences.threadSearchHistory;
  const searchHistoryGroup = useMemo((): FilterGroup | null => {
    if (searchHistory.length === 0) return null;
    const group = m(msg("Recent searches"));
    return {
      items: [
        ...searchHistory.map((entry) => ({
          id: `search:${entry}`,
          title: entry,
          group,
          on: entry === recalledQuery,
        })),
        {
          id: "clear-search-history",
          title: m(msg("Clear search history")),
          group,
          on: false,
        },
      ],
      select: (id) => {
        if (id === "clear-search-history") {
          if (recalledQuery !== null) changeQuery("");
          void savePreferences({ threadSearchHistory: [] });
          return true;
        }
        if (!id.startsWith("search:")) return false;
        const entry = id.slice("search:".length);
        // Choosing the running search again ends it.
        changeQuery(entry === recalledQuery ? "" : entry, entry !== recalledQuery);
        return true;
      },
    };
  }, [changeQuery, m, recalledQuery, searchHistory]);
  const machineByEnvironmentId = listEnvironments.machineByEnvironmentId;
  const { chipGroups, chipsKey } = useMemo(() => {
    const chipGroups = [
      filterGroup(
        m(msg({ context: "filter menu heading" })`Environment`),
        [
          { value: "all" as const, label: m(msg("All environments")) },
          ...filterEnvironments.map((environment) => ({
            value: environment.environmentId,
            label: environment.environmentLabel,
            systemImage:
              ENVIRONMENT_MACHINE_SYMBOLS[
                machineByEnvironmentId.get(environment.environmentId) ?? "server"
              ],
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
  }, [
    environmentFilter,
    filterEnvironments,
    m,
    machineByEnvironmentId,
    projectFilter,
    projectOptions,
    saveFilters,
  ]);
  const listChips = useMemo(
    (): ReadonlyArray<FilterGroup | ChipButton> =>
      recalledQuery === null
        ? chipGroups
        : [
            {
              id: "recalled-search",
              label: recalledQuery,
              active: true,
              dismisses: true,
              onPress: () => changeQuery(""),
            },
            ...chipGroups,
          ],
    [changeQuery, chipGroups, recalledQuery],
  );

  const searchEnvironmentIds =
    environmentFilter === "all"
      ? connectedEnvironments.map((environment) => environment.environmentId)
      : connectedEnvironments.some((environment) => environment.environmentId === environmentFilter)
        ? [environmentFilter]
        : [];
  const labelByEnvironmentId = useMemo(
    () => new Map(environments.map((entry) => [entry.environmentId, entry.environmentLabel])),
    [environments],
  );
  const projectByKey = useMemo(
    () => new Map(projects.map((project) => [`${project.environmentId}:${project.id}`, project])),
    [projects],
  );
  // A search also matches project titles (scratch projects have none worth matching) and, with
  // several environments, their names. Nothing is built until a search starts.
  const searchProjectTitleByKey = useMemo(
    () =>
      searching
        ? new Map(
            projects
              .filter((project) => !project.isScratch)
              .map((project) => [`${project.environmentId}:${project.id}`, project.title] as const),
          )
        : NO_PROJECT_TITLES,
    [projects, searching],
  );
  const environmentCount = environments.length;
  const searchEnvironmentLabelById = environmentCount > 1 ? labelByEnvironmentId : undefined;
  const { search: threadSearch, searchMatches } = useThreadListSearchMatches({
    threads,
    environmentIds: searchEnvironmentIds,
    projectRefs,
    query,
    projectTitleByKey: searchProjectTitleByKey,
    environmentLabelById: searchEnvironmentLabelById,
  });

  const [settledVisibleCount, setSettledVisibleCount] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);
  const [expandedSettledFolders, setExpandedSettledFolders] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [settledVisibleCountByFolder, setSettledVisibleCountByFolder] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  const [selection, setSelection] = useState<ThreadSelectionState>(IDLE_THREAD_SELECTION);
  const settledResetKey = `${environmentFilter}:${projectFilter}:${searchQuery}`;
  const [lastSettledResetKey, setLastSettledResetKey] = useState(settledResetKey);
  const resetSelection = lastSettledResetKey !== settledResetKey;
  if (resetSelection) {
    setLastSettledResetKey(settledResetKey);
    setSettledVisibleCount(THREAD_LIST_SETTLED_INITIAL_COUNT);
    setSettledVisibleCountByFolder((current) => (current.size === 0 ? current : new Map()));
  }

  const now = useThreadListNow(threads);
  const layoutTime = threadListLayoutTime({ threads, now, searchQuery: query });
  const workingShelfEnabled = preferences.workingShelfEnabled;
  const boringSidebarEnabled = preferences.boringSidebarEnabled;
  const settledProjectFoldersEnabled =
    boringSidebarEnabled && preferences.boringSidebarSettledProjectFolders && projectScope === null;
  const activeReorderDisabled = workingShelfEnabled || boringSidebarEnabled;
  const [showAllFolderKeys, setShowAllFolderKeys] = useState<ReadonlySet<string>>(() => new Set());
  const { projectFolders, folderScopes, folderScopeByKey } = useMemo(() => {
    if (!boringSidebarEnabled) {
      return {
        projectFolders: null,
        folderScopes: [] as ReadonlyArray<HomeProjectScope>,
        folderScopeByKey: new Map<string, HomeProjectScope>(),
      };
    }
    const scopes = buildBoringProjectFolderScopes({
      projectScopes,
      threads,
      filterScope: projectScope,
    });
    return {
      folderScopes: scopes,
      folderScopeByKey: new Map(scopes.map((scope) => [scope.key, scope] as const)),
      projectFolders: {
        groups: toProjectFolderGroups(scopes, projectScope !== null),
        collapsedKeys: new Set(preferences.threadListCollapsedProjectFolders),
        showAllKeys: showAllFolderKeys,
      } satisfies ThreadListProjectFolders,
    };
  }, [
    boringSidebarEnabled,
    projectScopes,
    threads,
    projectScope,
    preferences.threadListCollapsedProjectFolders,
    showAllFolderKeys,
  ]);
  // A thread can stop working when the threads change, or when its exit grace expires.
  const inboxVersion = useSyncExternalStore(
    threadListInboxReturns.subscribe,
    threadListInboxReturns.getSnapshot,
  );
  const inbox = useMemo(
    () => observeInbox(workingShelfEnabled && !boringSidebarEnabled ? threads : null, inboxVersion),
    [threads, workingShelfEnabled, boringSidebarEnabled, inboxVersion],
  );
  const {
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    pinReorderEnvironmentIds,
    activeReorderEnvironmentIds,
  } = listEnvironments;
  const moveAvailability = useMemo(() => {
    const sections = activeReorderDisabled
      ? (["pinned"] as const)
      : (["pinned", "active"] as const);
    return new Map(
      sections.flatMap((section) => [
        ...computeThreadMoveAvailability({
          allThreads: threads,
          section,
          reorderableEnvironmentIds:
            section === "pinned" ? pinReorderEnvironmentIds : activeReorderEnvironmentIds,
          pendingOrder,
          ordered: getThreadListOrderedSection({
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
    activeReorderDisabled,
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
    threadListToggledGroups,
  } = preferences;
  const toggledGroupKeys = useMemo(
    () => new Set(threadListToggledGroups),
    [threadListToggledGroups],
  );
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const settlementEnvIds = useMemo(
    () => (environmentFilter === "all" ? [...settlementEnvironmentIds] : [environmentFilter]),
    [environmentFilter, settlementEnvironmentIds],
  );
  const olderSettledScopes = useMemo(
    () =>
      settledProjectFoldersEnabled
        ? []
        : resolveOlderSettledScopes({
            environmentIds: settlementEnvIds,
            projectRefs,
          }),
    [settledProjectFoldersEnabled, settlementEnvIds, projectRefs],
  );
  const olderSettledShelf = useOlderSettledShelf({
    scopes: olderSettledScopes,
    expanded: !settledProjectFoldersEnabled && settledShelfExpanded,
    // A search lists only matches, so the shelf would page forever; loaded pages stay.
    visibleCount:
      !settledProjectFoldersEnabled && searchQuery.length === 0 ? settledVisibleCount : 0,
  });
  const olderSettledFolderInputs = useMemo(() => {
    if (!settledProjectFoldersEnabled) return [];
    return folderScopes.map((scope) => ({
      key: scope.key,
      scopes: resolveOlderSettledScopes({
        environmentIds: settlementEnvIds,
        projectRefs: scope.projectRefs,
      }),
      expanded: settledShelfExpanded && expandedSettledFolders.has(scope.key),
      visibleCount:
        searchQuery.length === 0
          ? (settledVisibleCountByFolder.get(scope.key) ?? OLDER_SETTLED_PAGE_SIZE)
          : 0,
    }));
  }, [
    settledProjectFoldersEnabled,
    folderScopes,
    settlementEnvIds,
    settledShelfExpanded,
    expandedSettledFolders,
    searchQuery,
    settledVisibleCountByFolder,
  ]);
  const olderSettledFolderShelves = useOlderSettledFolderShelves({
    folders: olderSettledFolderInputs,
  });
  const nonArchivedThreads = useMemo(
    () => threads.filter((thread) => thread.archivedAt === null),
    [threads],
  );
  const settledProjectFolders =
    useMemo((): ReadonlyArray<ThreadListSettledProjectFolderInput> | null => {
      if (!settledProjectFoldersEnabled) return null;
      return olderSettledFolderShelves.folders.flatMap((folder) => {
        const scope = folderScopeByKey.get(folder.key);
        if (scope === undefined) return [];
        const state = folder.resolveState(nonArchivedThreads);
        return [
          {
            key: folder.key,
            memberProjectRefs: scope.projectRefs,
            expanded: expandedSettledFolders.has(folder.key),
            visibleCount: folder.visibleCount,
            unloadedCount: state.unloadedCount,
            isListedSettled: folder.isListed,
            loading: state.loading,
            failed: state.failed,
          },
        ];
      });
    }, [
      settledProjectFoldersEnabled,
      olderSettledFolderShelves.folders,
      folderScopeByKey,
      nonArchivedThreads,
      expandedSettledFolders,
    ]);
  const { isListed: isListedSettled, unloadedCount: countUnloadedSettled } = olderSettledShelf;
  const unloadedSettledCount = useMemo(
    () =>
      settledProjectFoldersEnabled
        ? 0
        : countUnloadedSettled(
            nonArchivedThreads.filter((thread) =>
              olderSettledScopes.some(
                (scope) =>
                  scope.environmentId === thread.environmentId &&
                  (scope.projectIds === null || scope.projectIds.includes(thread.projectId)),
              ),
            ),
          ),
    [settledProjectFoldersEnabled, countUnloadedSettled, nonArchivedThreads, olderSettledScopes],
  );
  const layout = useMemo(
    () =>
      buildThreadListItems({
        pendingOrder,
        threads,
        environmentId: environmentFilter === "all" ? null : environmentFilter,
        projectRefs,
        searchQuery: query,
        matchedThreadKeys: new Set(searchMatches.keys()),
        projectTitleByKey: searchProjectTitleByKey,
        ...(searchEnvironmentLabelById === undefined
          ? {}
          : { environmentLabelById: searchEnvironmentLabelById }),
        settlementEnvironmentIds,
        snoozeEnvironmentIds,
        settledLimit: settledVisibleCount,
        now: layoutTime,
        workingShelfEnabled,
        workingShelfExpanded,
        projectFolders,
        settledProjectFolders,
        inboxReturnAt: inbox.returnedAt,
        isWorking: inbox.isWorking,
        snoozedShelfExpanded,
        settledShelfExpanded,
        selectedThreadKey,
        toggledGroupKeys,
        isListedSettled,
        unloadedSettledCount,
      }),
    [
      pendingOrder,
      threads,
      environmentFilter,
      projectRefs,
      query,
      searchMatches,
      searchProjectTitleByKey,
      searchEnvironmentLabelById,
      selectedThreadKey,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      settledVisibleCount,
      layoutTime,
      workingShelfEnabled,
      workingShelfExpanded,
      projectFolders,
      settledProjectFolders,
      inbox,
      snoozedShelfExpanded,
      settledShelfExpanded,
      toggledGroupKeys,
      isListedSettled,
      unloadedSettledCount,
    ],
  );
  const olderSettledFailed = useOlderSettledShelfGrowth(
    olderSettledShelf,
    layout.listedSettledThreads,
  );
  const failedSettledFolderKeys = useOlderSettledFolderShelvesGrowth(
    olderSettledFolderShelves,
    layout.settledProjectFolders,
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
      buildThreadListRowItems({
        items: layout.items,
        pendingTasks,
        projectFolders: layout.projectFolders,
        settledProjectFolders: layout.settledProjectFolders,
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
        groupHeadings: layout.groupHeadings,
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
    () => items.flatMap((item) => (item.type === "list-thread" ? [item.item.thread] : [])),
    [items],
  );
  const visibleKeys = useMemo(() => visibleThreads.map(threadSelectionKey), [visibleThreads]);
  const visibleKeySet = useMemo(() => new Set(visibleKeys), [visibleKeys]);
  const visibleKeySetRef = useRef<ReadonlySet<string>>(visibleKeySet);
  useLayoutEffect(() => {
    visibleKeySetRef.current = visibleKeySet;
  }, [visibleKeySet]);
  const cancelSelectionForRender = resetSelection || !focused;
  const effectiveSelection = useMemo(
    () =>
      cancelSelectionForRender
        ? selection.active
          ? exitThreadSelection()
          : selection
        : pruneThreadSelection(selection, visibleKeySet),
    [cancelSelectionForRender, selection, visibleKeySet],
  );
  if (effectiveSelection !== selection) {
    setSelection(effectiveSelection);
  }
  const selectionMode = effectiveSelection.active;
  const deletingSelection = effectiveSelection.active && effectiveSelection.phase === "deleting";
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
  const latestBulkStateRef = useRef({ selectionMode, deletingSelection, bulkPlan });
  useLayoutEffect(() => {
    latestBulkStateRef.current = { selectionMode, deletingSelection, bulkPlan };
  }, [selectionMode, deletingSelection, bulkPlan]);

  const startMultiSelect = useCallback(
    (thread?: EnvironmentThreadShell) => {
      if (deletingSelection) return;
      impactHaptic();
      setSelection((current) =>
        current.active && current.phase === "deleting"
          ? current
          : enterThreadSelection(thread === undefined ? undefined : threadSelectionKey(thread)),
      );
    },
    [deletingSelection],
  );
  const toggleMultiSelect = useCallback((thread: EnvironmentThreadShell) => {
    const currentBulk = latestBulkStateRef.current;
    if (!currentBulk.selectionMode || currentBulk.deletingSelection) return;
    impactHaptic();
    setSelection((current) =>
      !current.active || current.phase === "deleting"
        ? current
        : toggleThreadSelection(
            pruneThreadSelection(current, visibleKeySetRef.current),
            threadSelectionKey(thread),
          ),
    );
  }, []);
  const cancelSelection = useCallback(() => {
    if (deletingSelection) return;
    setSelection((current) =>
      current.active && current.phase === "deleting" ? current : exitThreadSelection(),
    );
  }, [deletingSelection]);
  const toggleSelectAll = useCallback(() => {
    const currentBulk = latestBulkStateRef.current;
    if (!currentBulk.selectionMode || currentBulk.deletingSelection) return;
    impactHaptic();
    setSelection((current) =>
      !current.active || current.phase === "deleting"
        ? current
        : toggleSelectAllThreads(current, visibleKeys),
    );
  }, [visibleKeys]);

  const hasVisibleThreads = visibleThreads.length > 0;
  const { rowChips, rowChipsKey } = useMemo(() => {
    const groups: ReadonlyArray<FilterGroup | ChipButton> = hasVisibleThreads
      ? [
          ...listChips,
          {
            id: "select-threads",
            label: m(msg({ context: "verb, enters multi-select mode for threads" })`Select`),
            icon: "checkmark.circle",
            active: selectionMode,
            onPress: selectionMode ? cancelSelection : () => startMultiSelect(),
          },
        ]
      : listChips;
    return {
      rowChips: groups,
      rowChipsKey: `${chipsKey}:select=${hasVisibleThreads ? (selectionMode ? "on" : "off") : "none"}`,
    };
  }, [listChips, chipsKey, hasVisibleThreads, m, selectionMode, cancelSelection, startMultiSelect]);

  const projectIconFallbacksByKey = useMemo(
    () => homeProjectIconFallbacksByKey(projectScopes),
    [projectScopes],
  );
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
  const syncingEnvironmentIds = useAtomValue(staleThreadRowEnvironmentIdsAtom);
  const contextFor = useCallback(
    (item: ThreadListThreadRow): ThreadRowContext => {
      const { thread, pinned } = item.item;
      const environmentId = thread.environmentId;
      const matchKey = threadSearchMatchKey({ environmentId, threadId: thread.id });
      const operate = operateScopes.get(environmentId);
      const projectKey = `${environmentId}:${thread.projectId}`;
      return {
        project: projectByKey.get(projectKey) ?? null,
        projectIconFallbacks: projectIconFallbacksByKey.get(projectKey),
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
          : !activeReorderDisabled && activeReorderEnvironmentIds.has(environmentId),
        // Only rows listed for their messages show one.
        searchMatch: layout.contentOnlyThreadKeys.has(matchKey)
          ? searchMatches.get(matchKey)
          : undefined,
        searchQuery: rowSearchQuery,
        threadSwipes: preferences.threadSwipes,
        rowLayout: threadRowLayout,
        selected: selectedThreadKey === `${environmentId}:${thread.id}`,
        selectionMode,
        multiSelected: selectedThreadKeys?.has(`${environmentId}:${thread.id}`) ?? false,
        onStartMultiSelect: startMultiSelect,
        onToggleMultiSelect: toggleMultiSelect,
        sidebarPane: inSidebar,
        syncing: syncingEnvironmentIds.has(environmentId),
      };
    },
    [
      projectByKey,
      projectIconFallbacksByKey,
      operateScopes,
      environmentCount,
      labelByEnvironmentId,
      listEnvironments,
      resolveProviderInstance,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      pinReorderEnvironmentIds,
      activeReorderDisabled,
      activeReorderEnvironmentIds,
      layout.contentOnlyThreadKeys,
      searchMatches,
      rowSearchQuery,
      threadRowLayout,
      preferences.threadSwipes,
      selectedThreadKey,
      selectionMode,
      selectedThreadKeys,
      startMultiSelect,
      toggleMultiSelect,
      inSidebar,
      syncingEnvironmentIds,
    ],
  );
  const toggleShelf = useCallback((kind: ShelfKind) => {
    const key = SHELF_PREFERENCE[kind];
    void savePreferences({ [key]: !readPreferences()[key] });
  }, []);
  const toggleProjectFolder = useCallback((folderKey: string) => {
    const next = new Set(readPreferences().threadListCollapsedProjectFolders);
    if (!next.delete(folderKey)) next.add(folderKey);
    void savePreferences({ threadListCollapsedProjectFolders: [...next] });
  }, []);
  const toggleThreadGroup = useCallback((heading: ThreadListGroupHeading) => {
    void savePreferences({
      threadListToggledGroups: toggleThreadGroupCollapse(
        readPreferences().threadListToggledGroups,
        heading.section,
        heading.group.id,
      ),
    });
  }, []);
  const toggleProjectFolderShowAll = useCallback((folderKey: string) => {
    setShowAllFolderKeys((current) => {
      const next = new Set(current);
      if (!next.delete(folderKey)) next.add(folderKey);
      return next;
    });
  }, []);
  const toggleSettledProjectFolder = useCallback((folderKey: string) => {
    setExpandedSettledFolders((current) => {
      const next = new Set(current);
      if (!next.delete(folderKey)) next.add(folderKey);
      return next;
    });
  }, []);
  const showMoreSettledFolder = useCallback((folderKey: string) => {
    setSettledVisibleCountByFolder((current) => {
      const next = new Map(current);
      next.set(
        folderKey,
        (next.get(folderKey) ?? OLDER_SETTLED_PAGE_SIZE) + OLDER_SETTLED_PAGE_SIZE,
      );
      return next;
    });
  }, []);
  const retrySettledFolder = olderSettledFolderShelves.retryFolder;
  const startNewThreadInProject = useCallback((project: HomeProjectScope["representative"]) => {
    beginNewChat();
    selectNewChatProject(project.environmentId, project.id);
    openNewChatWithDraft();
  }, []);
  const olderSettledState = olderSettledShelf.loading
    ? "loading"
    : olderSettledFailed
      ? "failed"
      : undefined;
  const retryOlderSettled = olderSettledShelf.retry;
  const showMoreSettled = useCallback(
    () =>
      showMoreOlderSettled({ retry: retryOlderSettled }, olderSettledFailed, () =>
        setSettledVisibleCount((count) => count + THREAD_LIST_SETTLED_PAGE_COUNT),
      ),
    [retryOlderSettled, olderSettledFailed],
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
  const listHeight =
    height - listBottomPadding - (Platform.OS === "ios" ? insets.top + insets.bottom : 0);
  const [shelfGap, setShelfGap] = useState(0);
  const canFit =
    items.length * SHELF_MIN_HEIGHT < listHeight &&
    (layout.workingCount > 0 || layout.snoozedCount > 0 || layout.settledCount > 0);
  if (!canFit && shelfGap > 0) setShelfGap(0);
  const spacing = useMemo(
    () => (canFit && width > 0 ? measureChatRows(rows, listHeight, setShelfGap) : null),
    [canFit, rows, listHeight, width],
  );
  useLayoutEffect(() => spacing?.subscribe(), [spacing]);
  const gap = spacing === null ? 0 : shelfGap;
  const renderers = spacing?.renderers ?? chatRenderers;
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
    [rows, renderers, insets.left, insets.right, listBottomPadding],
  );

  const hasAnyThreads =
    threads.some((thread) => thread.archivedAt === null) ||
    allPendingTasks.length > 0 ||
    layout.settledCount > 0 ||
    (boringSidebarEnabled &&
      (projects.some((project) => project.pinnedAt != null && project.archivedAt == null) ||
        projectScope !== null ||
        (layout.projectFolders?.length ?? 0) > 0));
  const preferredFolderProjectRef = useMemo(() => {
    if (selectedThreadKey === null) return null;
    const thread = threads.find(
      (entry) => `${entry.environmentId}:${entry.id}` === selectedThreadKey,
    );
    return thread ? { environmentId: thread.environmentId, projectId: thread.projectId } : null;
  }, [selectedThreadKey, threads]);

  const { title: emptyTitle, detail: emptyDetail } = listEmpty;
  const hiddenSettledCount = layout.hiddenSettledCount;

  // Chats stays mounted under a thread. Submit rows only when Chats is visible. A layout effect
  // hands rows known at mount to the list in the commit that mounts it; the list applies them in
  // a microtask, so they draw in the same frame instead of a scheduler turn later.
  useLayoutEffect(() => {
    if (!focused || !hasAnyThreads) return;
    // Android keeps Environment/Project filters in the header's funnel menu like apps/mobile.
    // A recalled search has no other visible sign, so its chip shows on Android too.
    const shownChips =
      Platform.OS === "android"
        ? rowChips.filter((chip) => "id" in chip && chip.id === "recalled-search")
        : rowChips;
    const chips =
      environmentCount > 0 && shownChips.length > 0
        ? [
            {
              type: "chips" as const,
              key: `chips:${recalledQuery ?? ""}:${rowChipsKey}`,
              data: { groups: shownChips },
            },
          ]
        : [];
    const listRows: ListItem<Rows>[] = [];
    let includesThread = false;
    for (const entry of items) {
      if (entry.type === "list-thread") {
        includesThread = true;
        listRows.push({
          type: threadRowCellType(entry.item),
          key: entry.key,
          data: { item: entry, context: contextFor(entry) },
        });
      } else if (entry.type === "list-group") {
        listRows.push({
          type: "group",
          key: entry.key,
          data: {
            heading: entry.heading,
            sharedWakeLabelText: entry.sharedWakeLabelText,
            canEdit: entry.heading.environmentIds.every(
              (id) => operateScopes.get(id)?.canOperate === true,
            ),
            sidebarPane: inSidebar,
            onToggle: () => toggleThreadGroup(entry.heading),
          },
        });
      } else if (entry.type === "list-pending") {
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
            sidebarPane: inSidebar,
            projectIconFallbacks: projectIconFallbacksByKey.get(
              `${environmentId}:${entry.pendingTask.projectId}`,
            ),
          },
        });
      } else if (entry.type === "list-project-folder") {
        const scope = folderScopeByKey.get(entry.folderKey);
        if (scope === undefined) continue;
        const targetProject = resolveProjectFolderNewThreadProject({
          scope,
          preferredProjectRef: preferredFolderProjectRef,
          canOperate: (environmentId) => operateScopes.get(environmentId)?.canOperate ?? false,
        });
        listRows.push({
          type: "projectFolder",
          key: entry.key,
          data: {
            scope,
            collapsed: entry.collapsed,
            hiddenCount: entry.hiddenCount,
            dot: entry.dot,
            sidebarPane: inSidebar,
            onToggle: () => toggleProjectFolder(entry.folderKey),
            ...(targetProject
              ? {
                  newThreadProjectKey: `${targetProject.environmentId}:${targetProject.id}`,
                  onNewThread: () => startNewThreadInProject(targetProject),
                }
              : {}),
          },
        });
      } else if (entry.type === "list-project-folder-more") {
        listRows.push({
          type: "projectFolderMore",
          key: entry.key,
          data: {
            hiddenCount: entry.hiddenCount,
            sidebarPane: inSidebar,
            onPress: () => toggleProjectFolderShowAll(entry.folderKey),
          },
        });
      } else if (entry.type === "list-settled-project-folder") {
        const scope = folderScopeByKey.get(entry.folderKey);
        if (scope === undefined) continue;
        listRows.push({
          type: "projectFolder",
          key: entry.key,
          data: {
            scope,
            collapsed: !entry.expanded,
            hiddenCount: entry.totalCount,
            dot: null,
            sidebarPane: inSidebar,
            onToggle: () => toggleSettledProjectFolder(entry.folderKey),
          },
        });
      } else if (entry.type === "list-settled-project-folder-more") {
        const failed =
          failedSettledFolderKeys.has(entry.folderKey) || (entry.failed && entry.hiddenCount === 0);
        const state = entry.loading ? "loading" : failed ? "failed" : undefined;
        listRows.push({
          type: "showMore",
          key: entry.key,
          data: {
            hiddenCount: entry.hiddenCount,
            state,
            indented: true,
            onPress: () =>
              showMoreOlderSettled(
                { retry: () => retrySettledFolder(entry.folderKey) },
                failed,
                () => showMoreSettledFolder(entry.folderKey),
              ),
            sidebarPane: inSidebar,
          },
        });
      } else {
        const kind: ShelfKind =
          entry.type === "list-working-shelf"
            ? "working"
            : entry.type === "list-snoozed-shelf"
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
            sidebarPane: inSidebar,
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
        data: {
          hiddenCount: hiddenSettledCount,
          state: olderSettledState,
          onPress: showMoreSettled,
          sidebarPane: inSidebar,
        },
      });
    }
    const next: ListItem<Rows>[] = [...chips, ...listRows];
    if (gap > 0) {
      const firstShelf = next.findIndex((row) => row.type === "shelf");
      if (firstShelf >= 0) {
        next.splice(firstShelf, 0, { type: "shelfGap", key: "shelf-gap", height: gap, data: null });
      }
    }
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
    gap,
    recalledQuery,
    items,
    contextFor,
    labelByEnvironmentId,
    machineByEnvironmentId,
    projectIconFallbacksByKey,
    operateScopes,
    folderScopeByKey,
    preferredFolderProjectRef,
    toggleProjectFolder,
    toggleThreadGroup,
    toggleProjectFolderShowAll,
    toggleSettledProjectFolder,
    failedSettledFolderKeys,
    retrySettledFolder,
    showMoreSettledFolder,
    startNewThreadInProject,
    toggleShelf,
    emptyTitle,
    emptyDetail,
    settledShelfExpanded,
    hiddenSettledCount,
    olderSettledState,
    showMoreSettled,
    rows,
    inSidebar,
  ]);

  // Cancel and the clear button empty the field in one step; apps/mobile remembers the search then.
  const handleSearchChange = (text: string) => {
    if (text.trim() === "" && recalledQuery === null && searchQuery.length > 1) {
      rememberThreadSearch(searchQuery);
    }
    changeQuery(text);
  };
  // Android keeps Environment and Project in this menu; iOS shows them as chips above the list.
  const headerFilterGroups = [
    ...(Platform.OS === "android" && environmentCount > 0 ? chipGroups : []),
    ...(searchHistoryGroup === null ? [] : [searchHistoryGroup]),
  ];
  const openEnvironments = () =>
    openAppLink({ kind: "settings", screen: { name: "Environments" } });
  const openAddEnvironment = () =>
    openAppLink({ kind: "settings", screen: { name: "AddEnvironment" } });
  const emptyState = deriveHomeEmptyState(workspaceState, projects.length, m);

  useHardwareKeyboardCommand(THREAD_JUMP_KEYBINDING_COMMANDS, (command) => {
    if (deletingSelection) return false;
    let index = threadJumpIndex(command);
    if (index < 0) return false;
    for (const entry of items) {
      if (entry.type !== "list-thread") continue;
      if (index-- === 0) {
        if (selectionMode) cancelSelection();
        rememberActiveThreadSearch();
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

  useHardwareKeyboardCommand(
    selectionMode && !deletingSelection ? SELECTION_DISMISS_COMMANDS : NO_HARDWARE_COMMANDS,
    () => {
      if (!selectionMode || deletingSelection) return false;
      cancelSelection();
      return true;
    },
  );

  useLayoutEffect(() => {
    if (Platform.OS !== "android" || !focused || !selectionMode || deletingSelection) return;
    stackNavigation.setOptions({ onAndroidBackPress: cancelSelection });
    return () => stackNavigation.setOptions({ onAndroidBackPress: undefined });
  }, [stackNavigation, focused, selectionMode, deletingSelection, cancelSelection]);

  const snoozeEnvironmentId = bulkPlan.snooze[0]?.environmentId;
  const snoozePresetSettings =
    snoozeEnvironmentId === undefined
      ? undefined
      : listEnvironments.snoozePresetsByEnvironmentId.get(snoozeEnvironmentId);

  const handleBulkSettle = () => {
    if (deletingSelection || bulkPlan.settle.length === 0) return;
    cancelSelection();
    void Actions.settleThreads(bulkPlan.settle);
  };
  const handleBulkUnsettle = () => {
    if (deletingSelection || bulkPlan.unsettle.length === 0) return;
    cancelSelection();
    void Actions.unsettleThreads(bulkPlan.unsettle);
  };
  const handleBulkSnooze = useCallback(
    (snoozedUntil: string) => {
      const current = latestBulkStateRef.current;
      if (
        !current.selectionMode ||
        current.deletingSelection ||
        current.bulkPlan.snooze.length === 0
      ) {
        return;
      }
      cancelSelection();
      void Actions.snoozeThreads(current.bulkPlan.snooze, snoozedUntil);
    },
    [cancelSelection],
  );
  const handleBulkUnsnooze = () => {
    if (deletingSelection || bulkPlan.unsnooze.length === 0) return;
    cancelSelection();
    void Actions.unsnoozeThreads(bulkPlan.unsnooze);
  };
  const handleBulkPin = () => {
    if (deletingSelection || bulkPlan.pin.length === 0) return;
    cancelSelection();
    void Actions.pinThreads(bulkPlan.pin);
  };
  const handleBulkUnpin = () => {
    if (deletingSelection || bulkPlan.unpin.length === 0) return;
    cancelSelection();
    void Actions.unpinThreads(bulkPlan.unpin);
  };
  const handleBulkRegenerateTitles = () => {
    if (deletingSelection || bulkPlan.regenerateTitle.length === 0) return;
    cancelSelection();
    void Actions.regenerateThreadTitles(bulkPlan.regenerateTitle);
  };
  const handleBulkMarkUnread = () => {
    if (deletingSelection || bulkPlan.markUnread.length === 0) return;
    cancelSelection();
    void Actions.markThreadsUnread(bulkPlan.markUnread);
  };
  const handleBulkArchive = () => {
    if (deletingSelection || bulkPlan.archive.length === 0) return;
    cancelSelection();
    void Actions.archiveThreads(bulkPlan.archive);
  };
  const handleBulkDelete = () => {
    if (deletingSelection || bulkPlan.delete.length === 0) return;
    setSelection((current) => beginThreadSelectionDelete(current));
    void Actions.confirmDeleteThreads(bulkPlan.delete).then(
      (deletedKeys) => {
        setSelection((current) =>
          finishThreadSelectionDelete(current, deletedKeys, visibleKeySetRef.current),
        );
      },
      () => {
        setSelection((current) =>
          finishThreadSelectionDelete(current, new Set(), visibleKeySetRef.current),
        );
      },
    );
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
                  syncing: connectionStatus.syncing,
                  onPress: openEnvironments,
                },
              }),
        }}
        search={{
          placeholder: m(msg("Search threads")),
          onChange: handleSearchChange,
        }}
        {...(headerFilterGroups.length > 0 ? { filters: filterMenu(headerFilterGroups) } : {})}
        {...(Platform.OS === "android" && hasVisibleThreads && !selectionMode
          ? {
              menu: {
                title: m(msg("More actions")),
                items: [
                  {
                    id: "select-threads",
                    title: m(msg("Select threads")),
                    icon: "checkmark.circle",
                    onPress: () => startMultiSelect(),
                  },
                ],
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
          sidebarPane={inSidebar}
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
          busy={deletingSelection}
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
