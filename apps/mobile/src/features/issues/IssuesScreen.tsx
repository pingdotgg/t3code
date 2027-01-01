import { AutoFixSelected } from "../../../../mobile-nitro/src/features/issueAutoFix/AutoFixSelected";
import { issueAutoFixControls } from "../settings/SettingsIssueAutoFixRouteScreen";
import { autoFixSelection } from "../../../../mobile-nitro/src/features/issueAutoFix/selection";
import { emptyIssueSelection, issueFixSelection } from "@t3tools/client-runtime/issue-fix";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  focusIssueTargets,
  focusOptions,
  visibleIssuePages,
  type ThreadFocus,
} from "@t3tools/client-runtime/recent-threads-focus";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import {
  applyIssueContinuations,
  groupIssues,
  holdIssuePages,
  issueFilterScopes,
  issueOrder,
  issueProjectChoiceKey,
  issueProjectChoices,
  createIssuePageRereader,
  type EnvironmentIssueEntry,
  type HeldIssuePage,
} from "@t3tools/client-runtime/issue-list";
import { issueTrackerDetailText } from "@t3tools/client-runtime/state/issue-trackers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  IssueInvolvement,
  IssueListCursors,
  IssueListInput,
  IssueListSort,
  IssueListState,
} from "@t3tools/contracts/issue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { use, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Pressable, Keyboard, Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useNavigation } from "@react-navigation/native";
import { useEnvironmentsWithScope } from "../../state/session";
import { appAtomRegistry } from "../../state/atom-registry";
import { issueAutoFix, serverEnvironment } from "../../state/server";
import { uuidv4 } from "../../lib/uuid";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import { SymbolView } from "../../components/ui/AppSymbol";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { usePaneRole } from "../../components/ui/Pane";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { type MessageResolver } from "../../i18n/messages";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { useProjects } from "../../state/entities";
import { issueEnvironment, useIssueList } from "../../state/issues";
import { useDebouncedValue } from "../../state/queries";
import { environmentPresentations } from "../../state/presentation";
import { appReturningAtom } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { useProjectsInSidebarOrder } from "../home/projects-in-sidebar-order";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useSearchScrollRestoration } from "../layout/workspace/useSearchScrollRestoration";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { isSelectedIssueRow, issueParamsKey } from "./issueParams";
import { IssueListRow } from "./IssueListRow";
import type { PullRequestFilterMenu } from "../pull-requests/PullRequestListFilters";
import { issueListFiltersAtom, issueProjectFilterAtom, issueSearchQuery } from "./issueListFilters";
import { issueViewMatches, type IssueSavedViewScope } from "./issueSavedViews";
import { SavedViewsMenu } from "../layout/workspace/SavedViewsMenu";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const DEFAULT_ISSUE_LIST_INPUT = { state: "open", involvement: "all", limit: 50 } as const;
const STATES = {
  open: msg({ context: "issue state" })`Open`,
  closed: msg({ context: "issue state" })`Closed`,
  all: msg("All states"),
} as const satisfies Record<IssueListState, string | Msg>;
const INVOLVEMENT = {
  all: msg({ context: "issue filter" })`Everyone`,
  assigned: msg("Assigned to you"),
  authored: msg("Opened by you"),
  mentioned: msg("Mentioning you"),
} as const satisfies Record<IssueInvolvement, string | Msg>;
const SORTS = {
  updated: msg("Recently updated"),
  created: msg({ context: "sort order" })`Newest`,
} as const satisfies Record<IssueListSort, string | Msg>;
// A 12dp inset keeps 16dp chips concentric with Android's 28dp ScreenContent corner.
const FILTER_ROW_STYLE =
  Platform.OS === "android"
    ? { paddingHorizontal: 12, paddingTop: 12, paddingBottom: 8, gap: 8 }
    : { paddingHorizontal: 16, paddingTop: 2, paddingBottom: 10, gap: 8 };

function choices<Value extends string>(
  options: Readonly<Record<Value, string | Msg>>,
  selected: Value,
  resolve: MessageResolver,
  /** Prefixes the ids, for a menu that holds more than one set of choices. */
  field?: string,
) {
  return (Object.entries(options) as Array<[Value, string | Msg]>).map(([id, title]) => ({
    id: field ? `${field}:${id}` : id,
    title: resolve(title),
    state: id === selected ? ("on" as const) : ("off" as const),
  }));
}

const rowKey = (item: EnvironmentIssueEntry) =>
  issueParamsKey({
    environmentId: item.environmentId,
    projectId: item.projectId,
    host: item.host,
    scope: item.scope,
    issueKey: item.key,
  });

export function IssuesScreen(
  props: {
    readonly sidebar?: boolean;
    readonly selectedIssueKey?: string | null;
    /** Places the list under a header of the caller's (the Android toolbar). */
    readonly renderFrame?: (filters: PullRequestFilterMenu | null, list: ReactNode) => ReactNode;
  } = {},
) {
  const gt = useGT();
  const messages = useMessages();
  const primaryColumn = use(NativePrimaryColumnContext);
  const workspace = useWorkspaceTabControls()!;
  const tab = useWorkspaceTabsSelector((state) => state.tabs.issues)!;
  const { environments } = useWorkspaceState();
  // Without providers, so a provider status check does not re-render the list.
  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const projects = useProjects();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  // UIKit insets the list by its column's safe area, which this context can report as 0.
  const columnSafeBottom = useNativeColumnLayoutMetrics()?.safeArea.bottom;
  const bottomSafeArea =
    Platform.OS === "ios" ? (columnSafeBottom ?? insets.bottom) : insets.bottom;
  const listRef = useRef<LegendListRef>(null);
  const [initialScrollOffset] = useState(() => workspace.getScrollOffset("issues"));
  const debouncedQuery = useDebouncedValue(issueSearchQuery(tab.query), 300);
  const query = tab.searchMode === "resting" ? "" : debouncedQuery;
  const [state, setState] = useState<IssueListState>("open");
  const [involvement, setInvolvement] = useState<IssueInvolvement>("all");
  const [project, setProject] = useAtom(issueProjectFilterAtom);
  const navigation = useNavigation();
  const [{ labels, assignee }, setFilters] = useAtom(issueListFiltersAtom);
  const { themeAppearance } = useAppearancePreferences();
  const [sort, setSort] = useState<IssueListSort>("updated");
  const listInput: IssueListInput = {
    ...DEFAULT_ISSUE_LIST_INPUT,
    state,
    involvement,
    ...(project === null ? {} : { projectId: project.projectId }),
    ...(query ? { query } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(assignee === null ? {} : { assignee: assignee.login }),
    ...(sort === "updated" ? {} : { sort }),
  };
  const capable = environments.filter(
    (environment) =>
      configs.get(environment.environmentId)?.environment.capabilities.issues === true,
  );
  const connected = capable.filter((environment) => environment.connectionState === "connected");
  const scopedCapable =
    project === null
      ? capable
      : capable.filter((environment) => environment.environmentId === project.environmentId);
  const scopedConnected =
    project === null
      ? connected
      : connected.filter((environment) => environment.environmentId === project.environmentId);
  const [focus, setFocus] = useState<ThreadFocus>(20);
  const recent = useAtomValue(environmentThreadShells.recentThreadProjectsAtom);
  const allTargets = scopedConnected
    .map((environment) => ({ environmentId: environment.environmentId, input: listInput }))
    .sort((left, right) => left.environmentId.localeCompare(right.environmentId));
  const { targets, excluded, scopedProjects } = focusIssueTargets(
    allTargets,
    projects,
    recent,
    focus,
  );
  const list = useIssueList(targets);
  const listKey = JSON.stringify(targets);
  // Only a pull may show the refresh control. A background read can start it before the bar inset
  // settles, and iOS then ends the refresh with the list resting under the header.
  const [pulledKey, setPulledKey] = useState<string | null>(null);
  if (pulledKey !== null && (pulledKey !== listKey || !list.isPending)) setPulledKey(null);
  const reconnecting =
    useAtomValue(appReturningAtom) && scopedCapable.length > 0 && scopedConnected.length === 0;

  const [pagesAtom] = useState(() =>
    Atom.make<ReadonlyMap<EnvironmentId, HeldIssuePage>>(new Map()),
  );
  const [pages, setPages] = useAtom(pagesAtom);
  const held = holdIssuePages(list.answers, pages, listKey);
  const activeListKey = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tracks which listing is mounted when a continuation settles.
  useLayoutEffect(() => {
    activeListKey.current = listKey;
    return () => {
      activeListKey.current = null;
    };
  }, [activeListKey, listKey]);
  const loadPage = useAtomCommand(issueEnvironment.listPage, { reportFailure: false });
  const readPage = async (environmentId: EnvironmentId, cursors: IssueListCursors) => {
    const result = await loadPage({
      environmentId,
      input: {
        ...(targets.find((t) => t.environmentId === environmentId)?.input ?? listInput),
        cursors,
      },
    });
    if (!AsyncResult.isFailure(result)) return result.value;
    const failure = squashAtomCommandFailure(result);
    return {
      failure: failure instanceof Error ? failure.message : messages(msg("The next page failed.")),
    };
  };
  const [rereadPages] = useState(createIssuePageRereader);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A refreshed first page reads the pages "Load more" had reached again from the server, so they show what changed.
  useEffect(() => {
    rereadPages(held, readPage, (environmentId, next) =>
      setPages((current) => new Map(current).set(environmentId, next)),
    );
  });
  const [loadingMore, setLoadingMore] = useState(false);
  const loading = useRef(false);
  const continuable = [...held].filter(
    ([, page]) => page.rereading === null && Object.keys(page.nextCursors).length > 0,
  );
  const moreFailure = [...held.values()].find((page) => page.moreFailure)?.moreFailure ?? null;
  const needsRetry = continuable.some(([, page]) => page.moreFailed);
  const loadMore = async (retry = false) => {
    // With nothing to continue, the spinner and new pages would only re-fire onEndReached forever.
    if (loading.current || continuable.length === 0 || (needsRetry && !retry)) return;
    loading.current = true;
    setLoadingMore(true);
    const loaded = await Promise.all(
      continuable.map(async ([environmentId, page]) => ({
        environmentId,
        page,
        result: await readPage(environmentId, page.nextCursors),
      })),
    );
    loading.current = false;
    setLoadingMore(false);
    if (activeListKey.current !== listKey) return;
    setPages((current) => applyIssueContinuations(current, list.readAnswers(), listKey, loaded));
  };

  const shown = visibleIssuePages(held, excluded);
  const groups = groupIssues(shown, query, scopedProjects, sort);
  const entries = groups.flatMap((group) => group.rows).sort(issueOrder(sort));
  const writable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const [selection, setSelection] = useState(emptyIssueSelection);
  const fixes = issueFixSelection(entries, writable, selection, setSelection);
  const listTopInset = fixes.count ? 0 : contentTopInset;
  useSearchScrollRestoration(tab.searchMode, () => {
    void listRef.current?.scrollToOffset({
      offset: tab.scrollOffset - listTopInset,
      animated: false,
    });
  });
  const openThread = useOpenThread();
  const autoFix = autoFixSelection({
    projects,
    entries,
    writable,
    selection,
    setSelection,
    registry: appAtomRegistry,
    enqueue: issueAutoFix.enqueueIssues,
    m: messages,
    checked: fixes.checked,
    supported: (id) => configs.get(id)?.environment.capabilities.issueAutoFix === true,
  });
  const startFixes = async () => {
    const result = await fixes.start({
      registry: appAtomRegistry,
      configValueAtom: serverEnvironment.configValueAtom,
      issues: issueEnvironment,
      threads: threadEnvironment,
      projects,
      randomUUID: uuidv4,
      creationSource: "mobile",
      m: messages,
    });
    if (!result) return;
    if (result.errors.length) Alert.alert(gt`Some issues need attention`, result.errors.join("\n"));
    else if (result.launched.length > 1)
      Alert.alert(gt`Started ${{ count: result.launched.length }} threads`);
    else if (result.launched[0]) openThread(result.launched[0]);
  };
  const filterScopes = issueFilterScopes(shown, scopedProjects);
  const orderedProjects = useProjectsInSidebarOrder(
    issueProjectChoices(projects, {
      environmentLabels: new Map(
        environments.map((environment) => [
          environment.environmentId,
          environment.environmentLabel,
        ]),
      ),
      servesIssues: (id) => configs.get(id)?.environment.capabilities.issues === true,
      selected: project,
    }),
  );
  const selectedProject =
    project === null
      ? undefined
      : orderedProjects.find(
          (candidate) =>
            candidate.environmentId === project.environmentId && candidate.id === project.projectId,
        );
  const notices = [
    // An environment that failed while another answered: its issues are missing from the rows.
    ...(entries.length > 0 && list.error ? [list.error] : []),
    ...groups.flatMap((group) => [
      ...(group.tracker.configured
        ? []
        : [
            `${group.tracker.host}: ${group.tracker.detail === null ? gt`This tracker cannot be read.` : issueTrackerDetailText(group.tracker.detail, messages)}`,
          ]),
      ...group.errors.map((error) => `${error.projectTitle}: ${error.message}`),
    ]),
  ];

  const paneRole = usePaneRole();
  const sidebar = props.sidebar === true || (primaryColumn !== null && paneRole === "sidebar");
  const selectedKey = props.selectedIssueKey ?? primaryColumn?.selectedIssueKey;
  const selectDetail = useSelectWorkspaceDetail();
  const selectIssue = (item: EnvironmentIssueEntry) => {
    Keyboard.dismiss();
    selectDetail({
      name: "Issue",
      params: {
        environmentId: String(item.environmentId),
        projectId: String(item.projectId),
        tracker: item.tracker,
        host: item.host,
        scope: item.scope,
        issueKey: item.key,
        initialSummary: item,
      },
    });
  };
  const scrollToTop = () =>
    void listRef.current?.scrollToOffset({ offset: -listTopInset, animated: false });

  const customized =
    state !== "open" ||
    involvement !== "all" ||
    project !== null ||
    sort !== "updated" ||
    labels.length > 0 ||
    assignee !== null;
  const projectMenuActions = (prefix?: string) => [
    {
      id: prefix ? `${prefix}:all` : "all",
      title: gt`All projects`,
      state: project === null ? ("on" as const) : ("off" as const),
    },
    ...orderedProjects.map((candidate) => {
      const value = issueProjectChoiceKey(candidate.environmentId, candidate.id);
      return {
        id: prefix ? `${prefix}:${value}` : value,
        title: candidate.title,
        state:
          project?.environmentId === candidate.environmentId && project.projectId === candidate.id
            ? ("on" as const)
            : ("off" as const),
      };
    }),
  ];
  const selectProjectChoice = (value: string) => {
    if (value === "all") {
      setProject(null);
    } else {
      const chosen = orderedProjects.find(
        (candidate) => issueProjectChoiceKey(candidate.environmentId, candidate.id) === value,
      );
      setProject(chosen ? { environmentId: chosen.environmentId, projectId: chosen.id } : null);
    }
  };
  // The Android header's filter button opens every filter, as the pull request list's does.
  const headerMenu: PullRequestFilterMenu | null =
    Platform.OS === "android"
      ? {
          actions: [
            {
              id: "state",
              title: gt({ context: "issue state filter" })`State`,
              subactions: choices(STATES, state, messages, "state"),
            },
            {
              id: "involvement",
              title: gt`Involvement`,
              subactions: choices(INVOLVEMENT, involvement, messages, "involvement"),
            },
            {
              id: "project",
              title: selectedProject?.title ?? gt({ context: "filter menu" })`Project`,
              subactions: projectMenuActions("project"),
            },
            {
              id: "labels",
              title: labels.length === 0 ? gt`Labels…` : gt`Labels (${{ count: labels.length }})…`,
            },
            {
              id: "assignee",
              title:
                assignee === null
                  ? gt`Assignee…`
                  : gt`Assignee: ${{ name: assignee.name ?? assignee.login }}…`,
            },
            {
              id: "sort",
              title: gt({ context: "noun, sort order menu" })`Sort`,
              subactions: choices(SORTS, sort, messages, "sort"),
            },
            {
              id: "reset",
              title: gt`Reset filters`,
              attributes: { disabled: !customized },
            },
          ],
          onSelect: (id) => {
            const colon = id.indexOf(":");
            const field = colon === -1 ? id : id.slice(0, colon);
            const value = colon === -1 ? "" : id.slice(colon + 1);
            if (field === "state") setState(value as IssueListState);
            if (field === "involvement") setInvolvement(value as IssueInvolvement);
            if (field === "project") selectProjectChoice(value);
            if (field === "sort") setSort(value as IssueListSort);
            if (field === "labels" || field === "assignee")
              navigation.navigate("IssueFilterSearch", { kind: field, scopes: filterScopes });
            if (field === "reset") {
              setState("open");
              setInvolvement("all");
              setProject(null);
              setSort("updated");
              setFilters({ labels: [], assignee: null });
            }
          },
          customized,
        }
      : null;

  const content = (
    <View className={sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>
      {fixes.count > 0 ? (
        <View className="gap-1 px-3 pb-2" style={{ paddingTop: contentTopInset }}>
          <View className="flex-row justify-center gap-2">
            <Button
              size="compact"
              tone="text"
              label={gt`Select all visible`}
              disabled={selection.pending}
              onPress={fixes.selectAll}
            />
            <Button
              size="compact"
              tone="text"
              label={gt`Clear`}
              disabled={selection.pending}
              onPress={fixes.clear}
            />
          </View>
          <AutoFixSelected
            action={autoFix}
            devices={connected.map((item) => ({
              environmentId: item.environmentId,
              label: item.environmentLabel,
            }))}
            ui={issueAutoFixControls}
            m={messages}
            registry={appAtomRegistry}
            commands={issueAutoFix}
            alert={Alert.alert}
          >
            <Button
              size="compact"
              fullWidth
              tone="primary"
              label={messages(fixes.label)}
              loading={selection.pending}
              onPress={() => void startFixes()}
            />
          </AutoFixSelected>
        </View>
      ) : null}
      <LegendList
        ref={listRef}
        data={entries}
        extraData={{ selectedKey, selection, writable }}
        keyExtractor={rowKey}
        estimatedItemSize={84}
        drawDistance={1_000}
        onEndReached={() => void loadMore()}
        onEndReachedThreshold={0.5}
        refreshControl={
          <RefreshControl
            refreshing={pulledKey !== null}
            onRefresh={() => {
              setPulledKey(listKey);
              list.refresh();
            }}
            // The list already accounts for the navigation header in its content inset.
            progressViewOffset={Platform.OS === "ios" ? 60 : undefined}
          />
        }
        alwaysBounceVertical
        showsVerticalScrollIndicator={Platform.OS !== "android"}
        recycleItems
        renderScrollComponent={Platform.OS === "ios" ? NativeScrollView : undefined}
        contentInsetAdjustmentBehavior="never"
        contentInset={Platform.OS === "ios" ? { top: listTopInset } : undefined}
        initialScrollOffset={
          initialScrollOffset > 0 ? initialScrollOffset - listTopInset : undefined
        }
        contentContainerStyle={{
          paddingBottom: Math.max(bottomSafeArea, workspace.bottomClearance),
        }}
        onScroll={(event) => {
          workspace.recordScrollOffset(
            "issues",
            Math.max(0, event.nativeEvent.contentOffset.y + listTopInset),
          );
        }}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => (
          <View className="flex-row items-center">
            {writable.has(item.environmentId) ? (
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: fixes.checked(item), disabled: selection.pending }}
                accessibilityLabel={gt`Select ${{ issue: item.displayKey }} ${{ title: item.title }}`}
                disabled={selection.pending}
                onPress={() => fixes.toggle(item)}
                className="min-h-11 w-11 items-center justify-center"
              >
                {fixes.checked(item) ? (
                  <SymbolView
                    name="checkmark.circle.fill"
                    size={21}
                    tintColorClassName="accent-primary"
                  />
                ) : (
                  <View className="size-5 rounded-full border border-foreground-muted" />
                )}
              </Pressable>
            ) : null}
            <View className="min-w-0 flex-1">
              <IssueListRow
                item={item}
                onSelect={selectIssue}
                selected={isSelectedIssueRow(selectedKey, item)}
                sidebar={sidebar}
              />
            </View>
          </View>
        )}
        // Lifted above the rows so an iOS filter menu's dismissal morph is not covered.
        ListHeaderComponentStyle={{ zIndex: 1 }}
        ListHeaderComponent={
          <>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ overflow: "visible" }}
              contentContainerStyle={
                sidebar && Platform.OS === "android"
                  ? { ...FILTER_ROW_STYLE, paddingHorizontal: 20 }
                  : FILTER_ROW_STYLE
              }
            >
              {recent.length && !project
                ? focusOptions.map(({ value, label }) => (
                    <Chip
                      key={value}
                      label={messages(label)}
                      selected={focus === value}
                      onPress={() => setFocus(value)}
                    />
                  ))
                : null}
              <SavedViewsMenu<IssueSavedViewScope>
                read={(preferences) => preferences.issueSavedViews}
                write={(issueSavedViews) => ({ issueSavedViews })}
                list="issue"
                suggestedName={involvement === "assigned" ? gt`Issues Assigned to Me` : ""}
                matches={issueViewMatches}
                scope={{
                  query: tab.searchMode === "resting" ? "" : tab.query,
                  state,
                  involvement,
                  sort,
                  labels,
                  assignee,
                  projectId: project?.projectId,
                  projectEnvironmentId: project?.environmentId,
                }}
                onApply={(view) => {
                  setState(view.state);
                  setInvolvement(view.involvement);
                  setProject(
                    view.projectId !== undefined && view.projectEnvironmentId !== undefined
                      ? { environmentId: view.projectEnvironmentId, projectId: view.projectId }
                      : null,
                  );
                  setSort(view.sort);
                  setFilters({ labels: view.labels, assignee: view.assignee });
                  const viewQuery = view.query.trim();
                  workspace.dispatch(
                    viewQuery
                      ? { type: "search", tab: "issues" }
                      : { type: "cancel", tab: "issues", scrollToTop: true },
                  );
                  workspace.dispatch({ type: "query", tab: "issues", query: viewQuery });
                  scrollToTop();
                }}
              />
              <ListFilterMenu
                label={messages(STATES[state])}
                active={state !== "open"}
                accessibilityLabel={gt`Filter by state`}
                actions={choices(STATES, state, messages)}
                onSelect={(id) => {
                  setState(id as IssueListState);
                  scrollToTop();
                }}
              />
              <ListFilterMenu
                label={messages(INVOLVEMENT[involvement])}
                active={involvement !== "all"}
                accessibilityLabel={gt`Filter by involvement`}
                actions={choices(INVOLVEMENT, involvement, messages)}
                onSelect={(id) => {
                  setInvolvement(id as IssueInvolvement);
                  scrollToTop();
                }}
              />
              <ListFilterMenu
                label={selectedProject?.title ?? gt({ context: "filter menu" })`Project`}
                active={project !== null}
                accessibilityLabel={gt`Filter by project`}
                actions={projectMenuActions()}
                onSelect={(id) => {
                  selectProjectChoice(id);
                  scrollToTop();
                }}
              />
              <Chip
                label={
                  labels.length === 0
                    ? gt`Labels`
                    : labels.length === 1
                      ? labels[0]!
                      : gt`Labels ${{ count: labels.length }}`
                }
                selected={labels.length > 0}
                trailingIcon="chevron.down"
                glass
                colorScheme={themeAppearance}
                accessibilityLabel={gt`Filter by label`}
                onPress={() =>
                  navigation.navigate("IssueFilterSearch", { kind: "labels", scopes: filterScopes })
                }
              />
              <Chip
                label={assignee === null ? gt`Assignee` : (assignee.name ?? assignee.login)}
                selected={assignee !== null}
                trailingIcon="chevron.down"
                glass
                colorScheme={themeAppearance}
                accessibilityLabel={gt`Filter by assignee`}
                onPress={() =>
                  navigation.navigate("IssueFilterSearch", {
                    kind: "assignee",
                    scopes: filterScopes,
                  })
                }
              />
              <ListFilterMenu
                label={messages(SORTS[sort])}
                active={sort !== "updated"}
                accessibilityLabel={gt`Sort issues`}
                actions={choices(SORTS, sort, messages)}
                onSelect={(id) => {
                  setSort(id as IssueListSort);
                  scrollToTop();
                }}
              />
            </ScrollView>
            {notices.map((notice) => (
              <Text key={notice} selectable className="px-4 py-1.5 text-sm text-foreground-muted">
                {notice}
              </Text>
            ))}
          </>
        }
        ListFooterComponent={
          loadingMore ? (
            <View className="items-center py-5">
              <AppActivityIndicator
                colorClassName="accent-icon"
                accessibilityLabel={gt`Loading more issues`}
              />
            </View>
          ) : needsRetry ? (
            <View className="items-center gap-2 px-8 py-4">
              {moreFailure ? (
                <Text className="text-xs text-foreground-muted">{moreFailure}</Text>
              ) : null}
              <Button
                label={gt`Try again`}
                accessibilityLabel={gt`Retry loading more issues`}
                onPress={() => void loadMore(true)}
              />
            </View>
          ) : continuable.length > 0 ? (
            // A filtered page can be too short to scroll, which leaves nothing to reach the end of.
            <View className="items-center py-4">
              <Button
                label={gt`Load more`}
                accessibilityLabel={gt`Load more issues`}
                onPress={() => void loadMore()}
              />
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          reconnecting || (list.awaitingFirstAnswer && list.answers.length === 0) ? (
            <View className="items-center py-12">
              <AppActivityIndicator colorClassName="accent-icon" />
            </View>
          ) : (
            <View className="px-8 py-12">
              <EmptyState
                title={
                  list.error
                    ? gt`Couldn't load issues`
                    : scopedConnected.length > 0
                      ? query
                        ? gt`No results`
                        : gt`No matching issues`
                      : scopedCapable.length > 0
                        ? gt`Environment offline`
                        : project !== null && connected.length > 0
                          ? gt`No matching issues`
                          : capable.length > 0
                            ? gt`Environment offline`
                            : environments.length > 0
                              ? gt`Issues unavailable`
                              : gt`Connect an environment`
                }
                detail={
                  list.error ??
                  (scopedConnected.length > 0
                    ? gt`Issues from your environments' projects appear here.`
                    : scopedCapable.length > 0
                      ? gt`Reconnect to load issues.`
                      : project !== null && connected.length > 0
                        ? gt`Issues from your environments' projects appear here.`
                        : capable.length > 0
                          ? gt`Reconnect to load issues.`
                          : environments.length > 0
                            ? gt`Update the environment's T3 Code server to browse issues.`
                            : gt`Add an environment in Settings to browse its issues.`)
                }
                variant="plain"
              />
            </View>
          )
        }
      />
    </View>
  );
  return props.renderFrame ? props.renderFrame(headerMenu, content) : content;
}
