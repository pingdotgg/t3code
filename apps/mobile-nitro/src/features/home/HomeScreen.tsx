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
  threadListV2ListItemsAreEqual,
  type ThreadListV2ThreadListItem,
} from "@t3tools/client-runtime/state/thread-list";
import { computeThreadMoveAvailability } from "@t3tools/client-runtime/state/thread-order";
import {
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
import type { EnvironmentId } from "@t3tools/contracts";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import {
  createListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  useSafeAreaInsets,
  View,
} from "react-nitro-renderer";

import type { DetailRoutes, RootRoutes } from "../../routes.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import {
  threadListEnvironmentsAtom,
  useDeadlinePassed,
  useThreadListNow,
  useThreadSearch,
  workspaceConnections,
  workspaceStateAtom,
} from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { MenuChips } from "../../ui/MenuChips.tsx";
import { type FilterGroup, filterGroup, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { HomeEmptyState, ListEmptyCard, ShelfHeader, ShowMoreRow } from "./ThreadListParts.tsx";
import { ThreadListRow, threadRowContextsEqual, type ThreadRowContext } from "./ThreadListRow.tsx";

type ShelfKind = "working" | "snoozed" | "settled";

type Rows = {
  chips: { readonly groups: ReadonlyArray<FilterGroup> };
  thread: {
    readonly item: ThreadListV2ThreadListItem;
    readonly context: ThreadRowContext;
    readonly onOpen: (thread: EnvironmentThreadShell) => void;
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
  thread: ({ item }) => (
    <ThreadListRow item={item.data.item} context={item.data.context} onOpen={item.data.onOpen} />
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

const NO_MATCHES: ReadonlyMap<string, EnvironmentThreadSearchMatch> = new Map();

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
  const presentation = workspaceConnectionStatusPresentation(useAtomValue(workspaceStateAtom));
  const hasStatus = presentation !== null;
  const [since, setSince] = useState(() => (hasStatus ? Date.now() : null));
  // oxlint-disable-next-line react/purity -- reads the clock only in the render-phase adjustment that runs when the status appears
  if (hasStatus !== (since !== null)) setSince(hasStatus ? Date.now() : null);
  const shown = useDeadlinePassed(since === null ? null : since + STATUS_SHOW_DELAY_MS);
  return shown ? presentation : null;
}

export function HomeScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const rootNavigation = useNavigation<StackNavigationProp<RootRoutes>>();
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const workspaceState = useAtomValue(workspaceStateAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const preferences = useAtomValue(preferencesAtom);
  const connectionStatus = useConnectionStatus();
  const [query, setQuery] = useState("");
  const searchQuery = query.trim();

  // apps/mobile's list chips: one machine or all, one project (by title, across machines) or all.
  const [environmentFilter, setEnvironmentFilter] = useState<EnvironmentId | "all">("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const connectedEnvironments = environments.filter(
    (environment) => environment.connectionState === "connected",
  );
  const projectTitles = [
    ...new Set(
      projects
        .filter(
          (project) => environmentFilter === "all" || project.environmentId === environmentFilter,
        )
        .map((project) => project.title),
    ),
  ].toSorted((left, right) => left.localeCompare(right));
  const projectRefs =
    projectFilter === "all"
      ? null
      : projects
          .filter(
            (project) =>
              project.title === projectFilter &&
              (environmentFilter === "all" || project.environmentId === environmentFilter),
          )
          .map((project) => ({ environmentId: project.environmentId, projectId: project.id }));
  const chipGroups = [
    filterGroup(
      "Environments",
      [
        { value: "all" as const, label: "All environments" },
        ...connectedEnvironments.map((environment) => ({
          value: environment.environmentId,
          label: environment.environmentLabel,
        })),
      ],
      environmentFilter,
      (value) => {
        setEnvironmentFilter(value);
        setProjectFilter("all");
      },
    ),
    filterGroup(
      "Projects",
      [
        { value: "all", label: "All projects" },
        ...projectTitles.map((title) => ({ value: title, label: title })),
      ],
      projectFilter,
      setProjectFilter,
    ),
  ];
  const chipsKey = `${environmentFilter}:${projectFilter}:${connectedEnvironments.length}:${projectTitles.join("|")}`;

  const searchEnvironmentIds =
    environmentFilter === "all"
      ? connectedEnvironments.map((environment) => environment.environmentId)
      : connectedEnvironments.some((environment) => environment.environmentId === environmentFilter)
        ? [environmentFilter]
        : [];
  const threadSearch = useThreadSearch(
    searchEnvironmentIds,
    query,
    projectRefs === null ? {} : { projectIds: projectRefs.map((ref) => ref.projectId) },
  );
  const searchMatches = useThreadListSearchMatches(threads, threadSearch);

  const [settledVisibleCount, setSettledVisibleCount] = useState(
    THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  );
  const settledResetKey = `${environmentFilter}:${projectFilter}:${searchQuery}`;
  const [lastSettledResetKey, setLastSettledResetKey] = useState(settledResetKey);
  if (lastSettledResetKey !== settledResetKey) {
    setLastSettledResetKey(settledResetKey);
    setSettledVisibleCount(THREAD_LIST_V2_SETTLED_INITIAL_COUNT);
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
  const reorderSections: ReadonlyArray<"pinned" | "active"> = workingShelfEnabled
    ? ["pinned"]
    : ["pinned", "active"];
  const moveAvailability = new Map(
    reorderSections.flatMap((section) => [
      ...computeThreadMoveAvailability({
        allThreads: threads,
        section,
        reorderableEnvironmentIds:
          section === "pinned" ? pinReorderEnvironmentIds : activeReorderEnvironmentIds,
        ordered: getThreadListV2OrderedSection({
          threads,
          section,
          now: layoutTime,
          settlementEnvironmentIds,
          snoozeEnvironmentIds,
        }),
      }),
    ]),
  );
  const layout = buildThreadListV2Items({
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
    workingShelfExpanded: preferences.threadListWorkingShelfExpanded,
    inboxReturnAt: inbox.returnedAt,
    isWorking: inbox.isWorking,
    snoozedShelfExpanded: preferences.threadListSnoozedShelfExpanded,
    settledShelfExpanded: preferences.threadListSettledShelfExpanded,
  });
  const items = buildThreadListV2ListItems({
    items: layout.items,
    pendingTasks: [],
    workingCount: layout.workingCount,
    workingShelfExpanded: preferences.threadListWorkingShelfExpanded,
    workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
    snoozedCount: layout.snoozedCount,
    snoozedShelfExpanded: preferences.threadListSnoozedShelfExpanded,
    snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
    settledCount: layout.settledCount,
    settledShelfExpanded: preferences.threadListSettledShelfExpanded,
    settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
    snoozeLabelNow: `${now.slice(0, 16)}:00.000Z`,
    snoozeEnvironmentIds,
    moveAvailability,
  });

  const labelByEnvironmentId = new Map(
    environments.map((environment) => [environment.environmentId, environment.environmentLabel]),
  );
  const projectTitleOf = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const openThread = (thread: EnvironmentThreadShell) =>
    navigation.push("Thread", {
      environmentId: thread.environmentId,
      threadId: thread.id,
      title: thread.title,
      subtitle: projectTitleOf.get(`${thread.environmentId}:${thread.projectId}`) ?? "",
    });
  const contextFor = (item: ThreadListV2ThreadListItem): ThreadRowContext => {
    const { thread, pinned } = item.item;
    const environmentId = thread.environmentId;
    const matchKey = threadSearchMatchKey({ environmentId, threadId: thread.id });
    return {
      // Only rows from several environments name theirs.
      environmentLabel:
        environments.length > 1 ? (labelByEnvironmentId.get(environmentId) ?? null) : null,
      machine: listEnvironments.machineByEnvironmentId.get(environmentId),
      providers: listEnvironments.providersByEnvironmentId.get(environmentId),
      settlementSupported: settlementEnvironmentIds.has(environmentId),
      snoozeSupported: snoozeEnvironmentIds.has(environmentId),
      snoozePresets: listEnvironments.snoozePresetsByEnvironmentId.get(environmentId),
      pinningSupported: listEnvironments.pinningEnvironmentIds.has(environmentId),
      autoSettleOptOutSupported: listEnvironments.autoSettleOptOutEnvironmentIds.has(environmentId),
      titleRegenerationSupported:
        listEnvironments.titleRegenerationEnvironmentIds.has(environmentId),
      reorderSupported: pinned
        ? pinReorderEnvironmentIds.has(environmentId)
        : !workingShelfEnabled && activeReorderEnvironmentIds.has(environmentId),
      // Only rows listed for their messages show one.
      searchMatch: layout.contentOnlyThreadKeys.has(matchKey)
        ? searchMatches.get(matchKey)
        : undefined,
      searchQuery: threadSearch.query,
    };
  };
  const toggleShelf = (kind: ShelfKind) => {
    const key = SHELF_PREFERENCE[kind];
    void savePreferences({ [key]: !preferences[key] });
  };
  const showMoreSettled = () =>
    setSettledVisibleCount((count) => count + THREAD_LIST_V2_SETTLED_PAGE_COUNT);

  const selectedEnvironmentLabel =
    environmentFilter === "all"
      ? null
      : (labelByEnvironmentId.get(environmentFilter) ?? "this environment");
  const listEmpty =
    searchQuery !== "" && threadSearch.isPending
      ? {
          title: "Searching thread messages…",
          detail: `Looking for "${searchQuery}" in messages.`,
        }
      : searchQuery !== "" && threadSearch.failed
        ? {
            title: "Search failed",
            detail: `Couldn't search messages for "${searchQuery}". Change the search to try again.`,
          }
        : searchQuery !== ""
          ? { title: "No results", detail: `No threads matching "${searchQuery}".` }
          : projectFilter !== "all"
            ? {
                title: `No threads in ${projectFilter}`,
                detail: "Choose another project or create a new task.",
              }
            : selectedEnvironmentLabel !== null
              ? {
                  title: `No threads in ${selectedEnvironmentLabel}`,
                  detail: "Choose another environment or create a new task.",
                }
              : { title: "No threads yet", detail: "Create a task to start a new coding session." };

  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        chips: (left, right) => left.key === right.key,
        thread: (left, right) =>
          threadListV2ListItemsAreEqual(left.data.item, right.data.item) &&
          threadRowContextsEqual(left.data.context, right.data.context),
        shelf: (left, right) =>
          left.data.count === right.data.count && left.data.expanded === right.data.expanded,
        showMore: (left, right) => left.data.hiddenCount === right.data.hiddenCount,
        empty: (left, right) =>
          left.data.title === right.data.title && left.data.detail === right.data.detail,
      },
    }),
  );

  const hasAnyThreads =
    threads.some((thread) => thread.archivedAt === null) || layout.settledCount > 0;

  // The native List owns its rows outside React.
  useEffect(() => {
    if (!hasAnyThreads) return;
    const chips =
      environments.length > 0
        ? [{ type: "chips" as const, key: `chips:${chipsKey}`, data: { groups: chipGroups } }]
        : [];
    const listRows: ListItem<Rows>[] = [];
    for (const entry of items) {
      if (entry.type === "v2-thread") {
        listRows.push({
          type: "thread",
          key: entry.key,
          data: { item: entry, context: contextFor(entry), onOpen: openThread },
        });
      } else if (entry.type !== "v2-pending") {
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
    if (listRows.length === 0) listRows.push({ type: "empty", key: "empty", data: listEmpty });
    if (preferences.threadListSettledShelfExpanded && layout.hiddenSettledCount > 0) {
      listRows.push({
        type: "showMore",
        key: "show-more",
        data: { hiddenCount: layout.hiddenSettledCount, onPress: showMoreSettled },
      });
    }
    rows.replaceData([...chips, ...listRows]);
  });

  const openEnvironments = () =>
    rootNavigation.navigate("Tabs", { screen: "SettingsTab", params: { screen: "Environments" } });
  const emptyState = deriveHomeEmptyState(workspaceState, projects.length);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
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
        search={{ placeholder: "Search", onChange: setQuery }}
        railCompose
      />
      {hasAnyThreads ? (
        <List
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={72}
          contentPadding={{ left: insets.left, right: insets.right, top: 4, bottom: 16 }}
          layout={{ flex: 1 }}
        />
      ) : (
        <HomeEmptyState
          title={emptyState.title}
          detail={emptyState.detail}
          {...(emptyState.showsAddEnvironment
            ? { action: { label: "Add environment", onPress: openEnvironments } }
            : {})}
        />
      )}
    </View>
  );
}
