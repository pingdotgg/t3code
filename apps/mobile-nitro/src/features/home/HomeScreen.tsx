import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { foldSearchText } from "@t3tools/shared/path";
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  buildThreadListItems,
  canLeadThreadList,
  buildThreadListRowItems,
  getThreadListOrderedSection,
  resolveOlderSettledScopes,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  threadGroupHeadingPermissions,
  threadGroupHeadingsEqual,
  threadListInboxReturns,
  threadListLayoutTime,
  type ProjectFolderDot,
  type ThreadListGroupHeading,
  type ThreadListProjectFolders,
  type ThreadListThreadRow,
} from "@t3tools/client-runtime/state/thread-list";
import { toggleThreadGroupCollapse } from "@t3tools/client-runtime/state/thread-groups";
import { threadJumpHintLabels } from "@t3tools/client-runtime/thread-jump-hints";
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
  leadFor,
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
  areAllProjectFoldersCollapsed,
  buildBoringProjectFolderScopes,
  buildHomeProjectScopes,
  canFilterHomeProjectScope,
  canPinHomeProjectScope,
  homeProjectDisplayNamesByKey,
  homeProjectIconFallbacksByKey,
  resolveHomeProjectFilterScope,
  resolveProjectFolderNewThreadProject,
  setAllProjectFoldersCollapsed,
  sortHomeProjectScopes,
  toProjectFolderGroups,
  type HomeProjectScope,
} from "@t3tools/client-runtime/state/home-project-scopes";
import {
  pickableProjectGroups,
  sameProjects,
} from "@t3tools/client-runtime/state/project-grouping";
import { createThreadRowProviderInstanceResolver } from "@t3tools/client-runtime/state/thread-provider-instance";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  withoutSidebarRowItem,
} from "@t3tools/client-runtime/thread-row-layout";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { THREAD_JUMP_KEYBINDING_COMMANDS } from "@t3tools/contracts/keybindings";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { msg } from "gt-i18n";
import {
  useCallback,
  useEffect,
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
  ListDataSource,
  List,
  type ListDataSourceConfig,
  type ListItem,
  type ListRenderers,
  type ViewRef,
  View,
} from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import {
  useAtomValueWhileVisible,
  useSyncExternalStoreWhileVisible,
} from "../../lib/useAtomValueWhileVisible.ts";
import {
  markEnvironmentShellSubmitted,
  markFirstThreadRowsSubmitted,
  markLiveThreadShellSubmitted,
} from "../../platform/startupTrace.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  beginNewChat,
  newChatDraftAtom,
  type PendingTask,
  pendingTasksAtom,
  selectNewChatProject,
} from "../../state/newChat.ts";
import { readNewThreadProject } from "../../state/newThreadProject.ts";
import {
  showMoreOlderSettled,
  useOlderSettledShelf,
  useOlderSettledShelfGrowth,
} from "../../state/olderSettledShelf.ts";
import type { Preferences } from "../../state/preferences.logic.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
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
import { launchingChatsAtom, withLaunchingThreads } from "../../state/threadOutbox.ts";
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
  useSearchField,
} from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, impactHaptic, isListScrolling, waitForScrollIdle } from "../../ui/uikit.ts";
import { reviewPrompt } from "../appStore/reviewPrompt.ts";
import { HostPressurePill } from "./HostPressurePill.tsx";
import * as Actions from "./threadListActions.ts";
import { ThreadListSelectionBar } from "./ThreadListSelectionBar.tsx";
import { ThreadSearchRecents } from "./ThreadSearchRecents.tsx";
import {
  openAppLink,
  openNewChatWithDraft,
  useSelectedSplitDetail,
} from "../../navigation/rootNavigation.ts";
import { selectSplitDetail, useIsSplitExpanded, useSplitRole } from "../../navigation/splitView.ts";
import {
  type HardwareKeyboardCommand,
  nextEnvironmentId,
  threadJumpHints,
  threadJumpIndex,
  useHardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands.ts";
import { openPendingTask, PendingTaskRow } from "./PendingTaskRow.tsx";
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
  ThreadListRow,
  threadRowsEqual,
  type ThreadRowContext,
  type ThreadRowData,
} from "./ThreadListRow.tsx";
import { useBottomInset, useListBottomPadding } from "../../ui/bottomInsets.ts";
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
  group: Parameters<typeof ThreadGroupHeader>[0] & { readonly sidebarPane: boolean };
  thread: ThreadRowData;
  threadGroup: ThreadRowData;
  threadSlim: ThreadRowData;
  threadFolderMultiline: ThreadRowData;
  pending: {
    readonly task: PendingTask;
    readonly showDivider: boolean;
    readonly environmentLabel: string | null;
    readonly machine: EnvironmentMachineKind | undefined;
    readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
    readonly sidebarPane: boolean;
    readonly jumpHint: string | undefined;
  };
  projectFolder: {
    readonly scope: HomeProjectScope;
    readonly collapsed: boolean;
    readonly hiddenCount: number;
    readonly dot: ProjectFolderDot | null;
    readonly disabled: boolean;
    readonly newThreadProjectKey?: string;
    readonly filteredToProject: boolean;
    readonly sidebarPane: boolean;
    readonly onToggle: () => void;
    readonly onNewThread?: () => void;
    readonly onFilterToProject?: () => void;
    readonly getAllFoldersCollapsed?: () => boolean;
    readonly onToggleAllFolders?: () => void;
    readonly onTogglePinProject?: () => void;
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
    readonly onPress: () => void;
    readonly sidebarPane: boolean;
  };
  empty: { readonly title: string; readonly detail: string };
};

const LIST_END_GAP = 16;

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
  threadFolderMultiline: ({ item }) => <ThreadListRow {...item.data} />,
  pending: ({ item }) => (
    <PendingTaskRow
      task={item.data.task}
      showDivider={item.data.showDivider}
      environmentLabel={item.data.environmentLabel}
      machine={item.data.machine}
      projectIconFallbacks={item.data.projectIconFallbacks}
      sidebarPane={item.data.sidebarPane}
      jumpHint={item.data.jumpHint}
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
      onPress={item.data.onPress}
      sidebarPane={item.data.sidebarPane}
    />
  ),
  empty: ({ item }) => <ListEmptyCard title={item.data.title} detail={item.data.detail} />,
};

// Android's list holds its first visible row in place, also at rest at its top, where a new thread
// would then go in out of sight. A row that never moves, first in the list, is held there instead.
const ANDROID_TOP_ROW_HEIGHT = 1;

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
    threadFolderMultiline: measured("threadFolderMultiline"),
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
): "thread" | "threadGroup" | "threadSlim" | "threadFolderMultiline" {
  if (item.outline !== undefined) return "threadGroup";
  if (item.variant === "folder-multiline") return "threadFolderMultiline";
  return item.variant === "slim" || item.variant === "folder" ? "threadSlim" : "thread";
}

const rowContent: NonNullable<ListDataSourceConfig<Rows>["isContentEqualByType"]> = {
  shelfGap: () => true,
  chips: (left, right) => left.key === right.key,
  group: (left, right) =>
    threadGroupHeadingsEqual(left.data.heading, right.data.heading) &&
    left.data.sharedWakeLabelText === right.data.sharedWakeLabelText &&
    left.data.canEdit === right.data.canEdit &&
    left.data.canPin === right.data.canPin &&
    left.data.canSettle === right.data.canSettle &&
    left.data.canSnooze === right.data.canSnooze &&
    left.data.snoozePresetSettings === right.data.snoozePresetSettings &&
    left.data.sidebarPane === right.data.sidebarPane,
  thread: sameThreadRow,
  threadGroup: sameThreadRow,
  threadSlim: sameThreadRow,
  threadFolderMultiline: sameThreadRow,
  pending: (left, right) =>
    left.data.task === right.data.task &&
    left.data.jumpHint === right.data.jumpHint &&
    left.data.showDivider === right.data.showDivider &&
    left.data.environmentLabel === right.data.environmentLabel &&
    left.data.machine === right.data.machine &&
    left.data.sidebarPane === right.data.sidebarPane &&
    sameProjects(left.data.projectIconFallbacks, right.data.projectIconFallbacks),
  projectFolder: (left, right) =>
    left.data.scope.key === right.data.scope.key &&
    left.data.scope.title === right.data.scope.title &&
    left.data.scope.pinned === right.data.scope.pinned &&
    left.data.scope.representative === right.data.scope.representative &&
    sameProjects(left.data.scope.projects, right.data.scope.projects) &&
    left.data.collapsed === right.data.collapsed &&
    left.data.hiddenCount === right.data.hiddenCount &&
    left.data.dot === right.data.dot &&
    left.data.disabled === right.data.disabled &&
    left.data.newThreadProjectKey === right.data.newThreadProjectKey &&
    left.data.filteredToProject === right.data.filteredToProject &&
    (left.data.onFilterToProject !== undefined) === (right.data.onFilterToProject !== undefined) &&
    (left.data.onToggleAllFolders !== undefined) ===
      (right.data.onToggleAllFolders !== undefined) &&
    (left.data.onTogglePinProject !== undefined) ===
      (right.data.onTogglePinProject !== undefined) &&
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

const NO_MATCHES: ReadonlyMap<string, EnvironmentThreadSearchMatch & { readonly leads: boolean }> =
  new Map();
const NO_PROJECT_TITLES: ReadonlyMap<string, string> = new Map();
const EMPTY_STRING_ARRAY: ReadonlyArray<string> = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const NO_PROJECT_FOLDERS: {
  readonly projectFolders: null;
  readonly folderScopeByKey: ReadonlyMap<string, HomeProjectScope>;
} = {
  projectFolders: null,
  folderScopeByKey: new Map(),
};
const pinningProjectScopes = new Set<string>();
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
  readonly selectedThreadKey: string | null;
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
  const hasMatches = search.matches.length > 0;
  const subjectByKey = useMemo(
    () =>
      new Map(
        (hasMatches ? filterSearchableThreads(threads) : []).map((thread) => [
          threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
          threadSearchSubject(
            thread,
            projectTitleByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null,
            environmentLabelById?.get(thread.environmentId) ?? null,
          ),
        ]),
      ),
    [environmentLabelById, hasMatches, projectTitleByKey, threads],
  );
  const rankedKeys = useMemo(() => {
    if (search.matches.length === 0) return [];
    return rankMessageMatches(
      search.matches,
      (match) => subjectByKey.get(threadSearchMatchKey(match)),
      foldSearchQuery(search.query),
      now,
      { picks: false },
    ).map(threadSearchMatchKey);
  }, [now, search.matches, search.query, subjectByKey]);
  const matchByKey = useMemo(
    () => new Map(search.matches.map((match) => [threadSearchMatchKey(match), match])),
    [search.matches],
  );
  const order = nextShownOrder(shownOrder, search.query, rankedKeys, Number.POSITIVE_INFINITY, {
    locked: search.isSettled,
    canLead: (key) =>
      canLeadThreadList({
        match: matchByKey.get(key),
        subject: subjectByKey.get(key),
        openThreadKey: input.selectedThreadKey,
        query: search.query,
        now,
      }),
  });
  if (order !== shownOrder) setShownOrder(order);
  const leadKey = leadFor(order, input.query);
  const searchMatches = useMemo(() => {
    if (order.keys.length === 0) return NO_MATCHES;
    return new Map(
      order.keys.flatMap((key) => {
        const match = matchByKey.get(key);
        return match ? [[key, { ...match, leads: key === leadKey }] as const] : [];
      }),
    );
  }, [leadKey, matchByKey, order]);
  return { search, searchMatches };
}

/** Takes the grace-expiry version so a memo keyed on it re-observes when a grace ends. */
function observeInbox(
  threads: Parameters<typeof threadListInboxReturns.observe>[0],
  _expiredGraceVersion: number,
) {
  return threadListInboxReturns.observe(threads);
}

const tracksInboxReturns = (preferences: Preferences) =>
  preferences.workingShelfEnabled && !preferences.boringSidebarEnabled;

/**
 * Covered Chats holds its rows, but a thread's place in the inbox is set when it is seen to stop
 * working. These keep seeing that, and read the setting live: Settings can change it meanwhile.
 */
function HiddenInboxObserver(props: { readonly searching: boolean }) {
  const tracked = useAtomValue(preferencesAtom, tracksInboxReturns);
  useLayoutEffect(() => {
    if (!tracked) threadListInboxReturns.observe(null);
  }, [tracked]);
  return tracked ? <HiddenInboxThreads searching={props.searching} /> : null;
}

function HiddenInboxThreads(props: { readonly searching: boolean }) {
  const shells = useAtomValue(
    props.searching
      ? environmentThreadShells.liveNavigationThreadShellsAtom
      : steadyNavigationThreadShellsAtom,
  );
  const launching = useAtomValue(launchingChatsAtom);
  const inboxVersion = useSyncExternalStore(
    threadListInboxReturns.subscribe,
    threadListInboxReturns.getSnapshot,
  );
  useLayoutEffect(() => {
    observeInbox(withLaunchingThreads(shells, launching), inboxVersion);
  }, [shells, launching, inboxVersion]);
  return null;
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
  const threadShellSync = useAtomValueWhileVisible(threadShellSyncAtom, focused);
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
  // Chats stays mounted under a thread and behind other tabs. What changes often is read only
  // while it is focused, which is also when its keyboard commands are registered.
  const focused = useIsFocused();
  const theme = useTheme();
  const m = useMessages();
  const horizontalInsets = useSafeArea("left", "right");
  const { height, width } = useScreenSize();
  const stackNavigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const splitExpanded = useIsSplitExpanded();
  const inSidebar = splitRole === "sidebar" && splitExpanded;
  // Split views keep the thread open beside the list, so nothing marks the end of reading it.
  const listAlone = focused && !inSidebar;
  // Asks the store for its rating sheet when a finished thread closes; drops the ask if covered.
  useEffect(() => (listAlone ? reviewPrompt.threadListShown() : undefined), [listAlone]);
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
  const shells = useAtomValueWhileVisible(
    searching
      ? environmentThreadShells.liveNavigationThreadShellsAtom
      : steadyNavigationThreadShellsAtom,
    focused,
  );
  const launching = useAtomValueWhileVisible(launchingChatsAtom, focused);
  const threads = useMemo(() => withLaunchingThreads(shells, launching), [shells, launching]);
  const activeDraftKey = useAtomValue(newChatDraftAtom, (draft) =>
    inSidebar && selectedSplitDetail?.name === "NewChat" && draft !== null
      ? `${draft.environmentId}:${draft.threadId}`
      : undefined,
  );
  const allPendingTasks = useAtomValueWhileVisible(pendingTasksAtom(activeDraftKey), focused);
  const pendingOrder = useAtomValue(pendingThreadOrderAtom);
  const projects = useAtomValueWhileVisible(environmentProjects.projectsAtom, focused);
  const workspaceState = useAtomValue(workspaceStateAtom);
  const environments = useAtomValueWhileVisible(workspaceConnections.environmentsAtom, focused);
  const listEnvironments = useAtomValueWhileVisible(threadListEnvironmentsAtom, focused);
  const operateScopes = useAtomValueWhileVisible(environmentOperateScopesAtom, focused);
  const preferences = useAtomValueWhileVisible(preferencesAtom, focused);
  const connectionStatus = useConnectionStatus();
  const changeQuery = useCallback((text: string) => {
    setActiveThreadSearch(text);
    setQuery(text);
  }, []);
  const searchField = useSearchField();
  const [searchOpen, setSearchOpen] = useState(false);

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
              MACHINE_SYMBOLS[machineByEnvironmentId.get(environment.environmentId) ?? "server"],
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
  const listChips: ReadonlyArray<FilterGroup | ChipButton> = chipGroups;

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
    selectedThreadKey,
    projectTitleByKey: searchProjectTitleByKey,
    environmentLabelById: searchEnvironmentLabelById,
  });

  const [settledVisibleCount, setSettledVisibleCount] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);
  const [selection, setSelection] = useState<ThreadSelectionState>(IDLE_THREAD_SELECTION);
  const settledResetKey = `${environmentFilter}:${projectFilter}:${searchQuery}`;
  const [lastSettledResetKey, setLastSettledResetKey] = useState(settledResetKey);
  const resetSelection = lastSettledResetKey !== settledResetKey;
  if (resetSelection) {
    setLastSettledResetKey(settledResetKey);
    setSettledVisibleCount(THREAD_LIST_SETTLED_INITIAL_COUNT);
  }

  const now = useThreadListNow(threads, focused);
  const layoutTime = threadListLayoutTime({ threads, now, searchQuery: query });
  const workingShelfEnabled = preferences.workingShelfEnabled;
  const boringSidebarEnabled = preferences.boringSidebarEnabled;
  const activeReorderDisabled = workingShelfEnabled || boringSidebarEnabled;
  const [showAllFolderKeys, setShowAllFolderKeys] = useState<ReadonlySet<string>>(EMPTY_STRING_SET);
  const collapsedProjectFolderSet = useMemo(
    () =>
      boringSidebarEnabled && preferences.threadListCollapsedProjectFolders.length > 0
        ? new Set(preferences.threadListCollapsedProjectFolders)
        : EMPTY_STRING_SET,
    [boringSidebarEnabled, preferences.threadListCollapsedProjectFolders],
  );
  const { projectFolders, folderScopeByKey } = useMemo(() => {
    if (!boringSidebarEnabled) return NO_PROJECT_FOLDERS;
    const scopes = buildBoringProjectFolderScopes({
      projectScopes,
      threads,
      filterScope: projectScope,
    });
    return {
      folderScopeByKey: new Map(scopes.map((scope) => [scope.key, scope] as const)),
      projectFolders: {
        groups: toProjectFolderGroups(scopes, projectScope !== null),
        collapsedKeys: collapsedProjectFolderSet,
        showAllKeys: showAllFolderKeys,
        multiline: preferences.boringSidebarMultilineRows,
      } satisfies ThreadListProjectFolders,
    };
  }, [
    boringSidebarEnabled,
    projectScopes,
    threads,
    projectScope,
    collapsedProjectFolderSet,
    preferences.boringSidebarMultilineRows,
    showAllFolderKeys,
  ]);
  // A thread can stop working when the threads change, or when its exit grace expires.
  const inboxVersion = useSyncExternalStoreWhileVisible(
    threadListInboxReturns.subscribe,
    threadListInboxReturns.getSnapshot,
    focused,
  );
  const inboxTracked = tracksInboxReturns(preferences);
  const inbox = useMemo(
    () => observeInbox(inboxTracked ? threads : null, inboxVersion),
    [threads, inboxTracked, inboxVersion],
  );
  const {
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    projectPinningEnvironmentIds,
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
  const olderSettledScopes = useMemo(
    () =>
      resolveOlderSettledScopes({
        environmentIds:
          environmentFilter === "all" ? [...settlementEnvironmentIds] : [environmentFilter],
        projectRefs,
      }),
    [environmentFilter, projectRefs, settlementEnvironmentIds],
  );
  const olderSettledShelf = useOlderSettledShelf({
    scopes: olderSettledScopes,
    expanded: settledShelfExpanded,
    // A search lists only matches, so the shelf would page forever; loaded pages stay.
    visibleCount: searchQuery.length === 0 ? settledVisibleCount : 0,
  });
  const { isListed: isListedSettled, unloadedCount: countUnloadedSettled } = olderSettledShelf;
  const unloadedSettledCount = useMemo(
    () =>
      countUnloadedSettled(
        threads.filter(
          (thread) =>
            thread.archivedAt === null &&
            olderSettledScopes.some(
              (scope) =>
                scope.environmentId === thread.environmentId &&
                (scope.projectIds === null || scope.projectIds.includes(thread.projectId)),
            ),
        ),
      ),
    [countUnloadedSettled, threads, olderSettledScopes],
  );
  const layout = useMemo(
    () =>
      buildThreadListItems({
        pendingOrder,
        threads,
        environmentId: environmentFilter === "all" ? null : environmentFilter,
        projectRefs,
        searchQuery: query,
        messageMatches: searchMatches,
        projectTitleByKey: searchProjectTitleByKey,
        ...(searchEnvironmentLabelById === undefined
          ? {}
          : { environmentLabelById: searchEnvironmentLabelById }),
        settledLimit: settledVisibleCount,
        now: layoutTime,
        workingShelfEnabled,
        workingShelfExpanded,
        projectFolders,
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
      settledVisibleCount,
      layoutTime,
      workingShelfEnabled,
      workingShelfExpanded,
      projectFolders,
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
  const pendingTasks = useMemo(() => {
    const scopedProjectKeys =
      projectRefs === null
        ? null
        : new Set(projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`));
    const foldedQuery = foldSearchText(searchQuery);
    return allPendingTasks.filter(
      (task) =>
        (environmentFilter === "all" || task.environmentId === environmentFilter) &&
        (scopedProjectKeys === null ||
          scopedProjectKeys.has(`${task.environmentId}:${task.projectId}`)) &&
        (foldedQuery === "" || foldSearchText(task.title).includes(foldedQuery)),
    );
  }, [allPendingTasks, environmentFilter, projectRefs, searchQuery]);
  const snoozeLabelNow = `${now.slice(0, 16)}:00.000Z`;
  const items = useMemo(
    () =>
      buildThreadListRowItems({
        items: layout.items,
        pendingTasks,
        projectFolders: layout.projectFolders,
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
      moveAvailability,
      m,
    ],
  );
  const jumpRows = useMemo(
    () => items.filter((entry) => entry.type === "list-thread" || entry.type === "list-pending"),
    [items],
  );
  // A new hold can freeze a different order while scrolling delays the native row update.
  const submittedJumpOrder = useRef<ReadonlyArray<string> | null>(null);
  const jumpHintsVisible = useSyncExternalStore(
    threadJumpHints.subscribe,
    threadJumpHints.getSnapshot,
    threadJumpHints.getSnapshot,
  );
  // Chats and Settings each keep a list mounted; only the one on screen may fix the numbering.
  const jumpHintByKey = useMemo(
    () =>
      jumpHintsVisible && focused
        ? threadJumpHintLabels(
            threadJumpHints.order(jumpRows.map((entry) => entry.key)),
            Platform.OS === "ios" ? "ios" : "android",
          )
        : null,
    [jumpHintsVisible, focused, jumpRows],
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

  const projectDisplayNameByKey = useMemo(
    () => homeProjectDisplayNamesByKey(projects, projectScopes),
    [projects, projectScopes],
  );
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
  const syncingEnvironmentIds = useAtomValueWhileVisible(staleThreadRowEnvironmentIdsAtom, focused);
  const contextFor = useCallback(
    (item: ThreadListThreadRow): ThreadRowContext => {
      const { thread, pinned } = item.item;
      const environmentId = thread.environmentId;
      const matchKey = threadSearchMatchKey({ environmentId, threadId: thread.id });
      // Only rows listed for their messages show one.
      const searchMatch = layout.contentOnlyThreadKeys.has(matchKey)
        ? searchMatches.get(matchKey)
        : undefined;
      const operate = operateScopes.get(environmentId);
      const projectKey = `${environmentId}:${thread.projectId}`;
      return {
        project: projectByKey.get(projectKey) ?? null,
        projectDisplayName: projectDisplayNameByKey.get(projectKey) ?? null,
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
        searchMatch,
        // Only rows that show the query get it, so a new one does not render the others.
        searchQuery: searchMatch ? rowSearchQuery : "",
        threadSwipes: preferences.threadSwipes,
        titleQuery: searchQuery,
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
      projectDisplayNameByKey,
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
      searchQuery,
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
  const folderKeys = useMemo(
    () =>
      boringSidebarEnabled && layout.projectFolders != null && layout.projectFolders.length > 0
        ? layout.projectFolders.map((folder) => folder.key)
        : EMPTY_STRING_ARRAY,
    [boringSidebarEnabled, layout.projectFolders],
  );
  const folderKeysRef = useRef<ReadonlyArray<string>>(folderKeys);
  const allFoldersCollapsed =
    boringSidebarEnabled && areAllProjectFoldersCollapsed(folderKeys, collapsedProjectFolderSet);
  const allFoldersCollapsedRef = useRef(allFoldersCollapsed);
  useLayoutEffect(() => {
    folderKeysRef.current = folderKeys;
    allFoldersCollapsedRef.current = allFoldersCollapsed;
  }, [folderKeys, allFoldersCollapsed]);
  const canToggleAllFolders = folderKeys.length > 1;
  const getAllFoldersCollapsed = useCallback(() => allFoldersCollapsedRef.current, []);
  const toggleAllFolders = useCallback(() => {
    const next = setAllProjectFoldersCollapsed(
      folderKeysRef.current,
      readPreferences().threadListCollapsedProjectFolders,
      !allFoldersCollapsedRef.current,
    );
    void savePreferences({ threadListCollapsedProjectFolders: next });
  }, []);
  const toggleProjectPin = useCallback(async (scope: HomeProjectScope) => {
    if (pinningProjectScopes.has(scope.key)) return;
    pinningProjectScopes.add(scope.key);
    try {
      const pinned = !scope.pinned;
      const failureTitle = pinned
        ? mNow(msg("Could not pin project"))
        : mNow(msg("Could not unpin project"));
      const canPinMember = (environmentId: EnvironmentId) =>
        appAtomRegistry
          .get(threadListEnvironmentsAtom)
          .projectPinningEnvironmentIds.has(environmentId) &&
        readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
      if (!scope.projects.every((member) => canPinMember(member.environmentId))) {
        alert(failureTitle, mNow(msg("This connection can no longer change it.")));
        return;
      }
      for (const member of scope.projects) {
        if (!canPinMember(member.environmentId)) {
          alert(failureTitle, mNow(msg("This connection can no longer change it.")));
          return;
        }
        const result = await runAtomCommand(appAtomRegistry, projectEnvironment.update, {
          environmentId: member.environmentId,
          input: { projectId: member.id, pinned },
        });
        if (result._tag !== "Success") {
          if (!isAtomCommandInterrupted(result)) {
            const failure = squashAtomCommandFailure(result);
            const message =
              failure instanceof Error
                ? (errorDisplayMessage(failure, mNow) ?? failure.message)
                : mNow(msg("An error occurred."));
            alert(failureTitle, message);
          }
          return;
        }
      }
    } finally {
      pinningProjectScopes.delete(scope.key);
    }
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
  const startNewThreadInProject = useCallback((picked: HomeProjectScope["representative"]) => {
    const project = readNewThreadProject(picked);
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

  const [rows] = useState(() => new ListDataSource<Rows>({ isContentEqualByType: rowContent }));
  const [noticeClearance, setNoticeClearance] = useState(0);
  // Only subscribe to the top safe area on iOS when rows could fit in one screen (shelf gap),
  // avoiding re-renders at cold launch and on every navigation-bar collapse frame while scrolling.
  const mightFitShelves =
    items.length * SHELF_MIN_HEIGHT < height &&
    (layout.workingCount > 0 || layout.snoozedCount > 0 || layout.settledCount > 0);
  const topInset = useSafeArea(
    ...(Platform.OS === "ios" && mightFitShelves ? ["top" as const] : []),
  ).top;
  const bottomInset = useBottomInset();
  const listBottomPadding = useListBottomPadding(LIST_END_GAP, noticeClearance);
  const listHeight =
    height -
    listBottomPadding -
    (Platform.OS === "ios" ? topInset + bottomInset : ANDROID_TOP_ROW_HEIGHT);
  const [shelfGap, setShelfGap] = useState(0);
  const canFit = mightFitShelves && items.length * SHELF_MIN_HEIGHT < listHeight;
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
          left: horizontalInsets.left,
          right: horizontalInsets.right,
          top: 0,
          bottom: listBottomPadding,
        }}
        layout={{ flex: 1 }}
      />
    ),
    [rows, renderers, horizontalInsets.left, horizontalInsets.right, listBottomPadding],
  );

  const hasAnyThreads =
    threads.some((thread) => thread.archivedAt === null) ||
    allPendingTasks.length > 0 ||
    layout.settledCount > 0 ||
    (boringSidebarEnabled &&
      (projectScopes.some((scope) => scope.pinned && !scope.archived) ||
        projectScope !== null ||
        (layout.projectFolders?.length ?? 0) > 0));
  const preferredFolderProjectRef = useMemo(() => {
    if (!boringSidebarEnabled || selectedThreadKey === null) return null;
    const thread = threads.find(
      (entry) => `${entry.environmentId}:${entry.id}` === selectedThreadKey,
    );
    return thread ? { environmentId: thread.environmentId, projectId: thread.projectId } : null;
  }, [boringSidebarEnabled, selectedThreadKey, threads]);

  const { title: emptyTitle, detail: emptyDetail } = listEmpty;
  const hiddenSettledCount = layout.hiddenSettledCount;

  // Chats stays mounted under a thread. Submit rows only when Chats is visible. A layout effect
  // hands rows known at mount to the list in the commit that mounts it; the list applies them in
  // a microtask, so they draw in the same frame instead of a scheduler turn later.
  useLayoutEffect(() => {
    if (!focused || !hasAnyThreads) return;
    // Android keeps Environment/Project filters in the header's funnel menu like apps/mobile.
    const shownChips = Platform.OS === "android" ? [] : rowChips;
    const chips =
      environmentCount > 0 && shownChips.length > 0
        ? [
            {
              type: "chips" as const,
              key: `chips:${rowChipsKey}`,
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
          data: {
            item: entry,
            context: contextFor(entry),
            jumpHint: jumpHintByKey?.get(entry.key),
          },
        });
      } else if (entry.type === "list-group") {
        listRows.push({
          type: "group",
          key: entry.key,
          data: {
            heading: entry.heading,
            sharedWakeLabelText: entry.sharedWakeLabelText,
            ...threadGroupHeadingPermissions({
              heading: entry.heading,
              canOperate: (id) => operateScopes.get(id)?.canOperate === true,
              canTriage: (id) => operateScopes.get(id)?.denied !== true,
              pinningEnvironmentIds: listEnvironments.pinningEnvironmentIds,
              settlementEnvironmentIds,
              snoozeEnvironmentIds,
            }),
            snoozePresetSettings: listEnvironments.snoozePresetsByEnvironmentId.get(
              entry.heading.environmentIds[0]!,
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
            jumpHint: jumpHintByKey?.get(entry.key),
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
        const filteredToProject = projectScope !== null && projectScope.key === scope.key;
        const canFilterToProject = canFilterHomeProjectScope(scope, filteredToProject);
        const canPinProject = canPinHomeProjectScope({
          scope,
          canPinEnvironment: (environmentId) =>
            projectPinningEnvironmentIds.has(environmentId) &&
            operateScopes.get(environmentId)?.canOperate === true,
        });
        listRows.push({
          type: "projectFolder",
          key: entry.key,
          data: {
            scope,
            collapsed: entry.collapsed,
            hiddenCount: entry.hiddenCount,
            dot: entry.dot,
            disabled: entry.disabled,
            filteredToProject,
            sidebarPane: inSidebar,
            onToggle: () => toggleProjectFolder(entry.folderKey),
            ...(targetProject
              ? {
                  newThreadProjectKey: `${targetProject.environmentId}:${targetProject.id}`,
                  onNewThread: () => startNewThreadInProject(targetProject),
                }
              : {}),
            ...(canFilterToProject
              ? {
                  onFilterToProject: () =>
                    saveFilters({ projectKey: filteredToProject ? null : scope.key }),
                }
              : {}),
            ...(canToggleAllFolders
              ? {
                  getAllFoldersCollapsed,
                  onToggleAllFolders: toggleAllFolders,
                }
              : {}),
            ...(canPinProject ? { onTogglePinProject: () => void toggleProjectPin(scope) } : {}),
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
    if (Platform.OS === "android") {
      next.unshift({ type: "shelfGap", key: "top", height: ANDROID_TOP_ROW_HEIGHT, data: null });
    }
    // Retained row versions still incur a native snapshot apply when the source publishes.
    const changed =
      rows.itemCount !== next.length ||
      next.some((item, index) => !sameListItem(rows.getItem(index), item));
    const submit = () => {
      if (changed) rows.replaceData(next);
      submittedJumpOrder.current = jumpHintByKey ? [...jumpHintByKey.keys()] : null;
      if (includesThread) markFirstThreadRowsSubmitted();
    };
    if (changed && rows.itemCount > 0 && isListScrolling()) {
      let cancelled = false;
      void waitForScrollIdle().then(() => {
        if (!cancelled) submit();
      });
      return () => {
        cancelled = true;
      };
    }
    submit();
  }, [
    focused,
    hasAnyThreads,
    environmentCount,
    rowChipsKey,
    rowChips,
    gap,
    items,
    jumpHintByKey,
    contextFor,
    labelByEnvironmentId,
    machineByEnvironmentId,
    projectIconFallbacksByKey,
    operateScopes,
    listEnvironments,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    folderScopeByKey,
    preferredFolderProjectRef,
    projectScope,
    canToggleAllFolders,
    projectPinningEnvironmentIds,
    saveFilters,
    toggleProjectFolder,
    getAllFoldersCollapsed,
    toggleAllFolders,
    toggleProjectPin,
    toggleThreadGroup,
    toggleProjectFolderShowAll,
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
    if (text.trim() === "" && searchQuery.length > 1) {
      rememberThreadSearch(searchQuery);
    }
    changeQuery(text);
  };
  // Android keeps Environment and Project in this menu; iOS shows them as chips above the list.
  const headerFilterGroups = Platform.OS === "android" && environmentCount > 0 ? chipGroups : [];
  const searchHistory = preferences.threadSearchHistory;
  const showSearchRecents = searchOpen && query === "" && searchHistory.length > 0;
  const openEnvironments = () =>
    openAppLink({ kind: "settings", screen: { name: "Environments" } });
  const openAddEnvironment = () =>
    openAppLink({ kind: "settings", screen: { name: "AddEnvironment" } });
  const emptyState = deriveHomeEmptyState(workspaceState, projects.length, m);

  useHardwareKeyboardCommand(THREAD_JUMP_KEYBINDING_COMMANDS, (command) => {
    if (deletingSelection) return false;
    const index = threadJumpIndex(command);
    if (index < 0) return false;
    const order =
      submittedJumpOrder.current ?? threadJumpHints.order(jumpRows.map((row) => row.key));
    const key = order[index];
    const entry = jumpRows.find((row) => row.key === key);
    if (entry === undefined) return false;
    if (selectionMode) cancelSelection();
    if (entry.type === "list-pending") {
      const { pendingTask } = entry;
      void openPendingTask(
        pendingTask,
        environmentCount > 1 ? (labelByEnvironmentId.get(pendingTask.environmentId) ?? null) : null,
      );
      return true;
    }
    rememberActiveThreadSearch();
    openAppLink({
      kind: "thread",
      environmentId: entry.item.thread.environmentId,
      threadId: entry.item.thread.id,
    });
    return true;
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
      {focused ? null : <HiddenInboxObserver searching={searching} />}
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
          onActiveChange: setSearchOpen,
          field: searchField,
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
      {showSearchRecents ? (
        <View
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          style={{ background: inSidebar ? theme.drawer : theme.screen }}
        >
          <ThreadSearchRecents
            searches={searchHistory}
            sidebarPane={inSidebar}
            onSelect={searchField.setText}
            onClear={() => void savePreferences({ threadSearchHistory: [] })}
          />
        </View>
      ) : null}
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
