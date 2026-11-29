import { useAtom, useAtomValue } from "@effect/atom-react";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import {
  applyIssueContinuations,
  groupIssues,
  holdIssuePages,
  issueFilterScopes,
  issueOrder,
  createIssuePageRereader,
  type EnvironmentIssueEntry,
  type HeldIssuePage,
} from "@t3tools/client-runtime/issue-list";
import { issueTrackerDetailText } from "@t3tools/client-runtime/state/issue-trackers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, IssueListCursors, IssueListInput } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Keyboard, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { usePaneRole } from "../../components/ui/Pane";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { m } from "../../i18n/messages";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { useProjects } from "../../state/entities";
import { issueEnvironment, useIssueList } from "../../state/issues";
import { useDebouncedValue } from "../../state/queries";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { useSearchScrollRestoration } from "../layout/workspace/useSearchScrollRestoration";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import type { PullRequestFilterMenu } from "../pull-requests/PullRequestListFilters";
import { openSettings } from "../settings/settings-navigation";
import { IssueListFilterBar, useIssueHeaderMenu } from "./IssueListFilterControls";
import { issueSearchQuery } from "./issueListFilters";
import {
  buildIssueHostOptions,
  buildIssueProjectOptions,
  decodeIssueProjectOptionId,
  encodeIssueProjectOptionId,
  shouldShowIssueHost,
} from "./issueListOptions";
import { IssueListEmptyState, IssueListNotices } from "./IssueListNotices";
import { IssueListRow } from "./IssueListRow";
import { issueParamsKey } from "./issueParams";
import { useIssueListControls } from "./useIssueListControls";

const DEFAULT_ISSUE_LIST_INPUT = { state: "open", involvement: "all", limit: 50 } as const;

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
    readonly renderFrame?: (filters: PullRequestFilterMenu | null, list: ReactNode) => ReactNode;
  } = {},
) {
  const gt = useGT();
  const messages = useMessages();
  const primaryColumn = use(NativePrimaryColumnContext);
  const workspace = useWorkspaceTabs()!;
  const { environments } = useWorkspaceState();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const projects = useProjects();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const columnSafeBottom = useNativeColumnLayoutMetrics()?.safeArea.bottom;
  const bottomSafeArea =
    Platform.OS === "ios" ? (columnSafeBottom ?? insets.bottom) : insets.bottom;
  const listRef = useRef<LegendListRef>(null);
  const tab = workspace.state.tabs.issues;
  const [initialScrollOffset] = useState(() => workspace.getScrollOffset("issues"));
  useSearchScrollRestoration(tab.searchMode, () => {
    void listRef.current?.scrollToOffset({
      offset: tab.scrollOffset - contentTopInset,
      animated: false,
    });
  });
  const debouncedQuery = useDebouncedValue(issueSearchQuery(tab.query), 300);
  const query = tab.searchMode === "resting" ? "" : debouncedQuery;
  const navigation = useNavigation();
  const { controls, patchControls, resetControls, applySavedView } = useIssueListControls();
  const { state, involvement, sort, host, projectId, projectEnvironmentId, labels, assignee } =
    controls;

  const listInput: IssueListInput = {
    ...DEFAULT_ISSUE_LIST_INPUT,
    state,
    involvement,
    ...(host !== null ? { host } : {}),
    ...(projectId !== null ? { projectId } : {}),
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
  const targetEnvironments =
    projectId !== null && projectEnvironmentId !== null
      ? connected.filter((environment) => environment.environmentId === projectEnvironmentId)
      : connected;
  const targets = targetEnvironments
    .map((environment) => ({ environmentId: environment.environmentId, input: listInput }))
    .sort((left, right) => left.environmentId.localeCompare(right.environmentId));
  const list = useIssueList(targets);

  const [pagesAtom] = useState(() =>
    Atom.make<ReadonlyMap<EnvironmentId, HeldIssuePage>>(new Map()),
  );
  const [pages, setPages] = useAtom(pagesAtom);
  const listKey = JSON.stringify(targets);
  const held = holdIssuePages(list.answers, pages, listKey);
  const activeListKey = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tracks which listing is mounted when a continuation settles.
  useLayoutEffect(() => {
    activeListKey.current = listKey;
    return () => {
      activeListKey.current = null;
    };
  }, [listKey]);
  const loadPage = useAtomCommand(issueEnvironment.listPage, { reportFailure: false });
  const readPage = async (environmentId: EnvironmentId, cursors: IssueListCursors) => {
    const result = await loadPage({ environmentId, input: { ...listInput, cursors } });
    if (!AsyncResult.isFailure(result)) return result.value;
    const failure = squashAtomCommandFailure(result);
    return {
      failure: failure instanceof Error ? failure.message : m(msg("The next page failed.")),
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

  const groups = groupIssues(held, query, projects, sort);
  const entries = groups.flatMap((group) => group.rows).sort(issueOrder(sort));
  const filterScopes = issueFilterScopes(held, projects);
  const environmentLabels = new Map(
    environments.map((env) => [env.environmentId, env.environmentLabel]),
  );
  const hostOptions = buildIssueHostOptions({
    projects,
    configs,
    held,
    selectedHost: host,
    allLabel: gt("All platforms", { $context: "issue host filter" }),
  });
  const projectOptions = buildIssueProjectOptions({
    projects,
    configs,
    held,
    environmentLabels,
    selectedHost: host,
    selectedProjectId: projectId,
    selectedEnvironmentId: projectEnvironmentId,
    allLabel: gt("All projects", { $context: "issue project filter" }),
  });
  const activeProjectIdKey = encodeIssueProjectOptionId(projectEnvironmentId, projectId);
  const selectedHostOption = hostOptions.find((option) => option.host === host?.toLowerCase());
  const selectedProjectOption = projectOptions.find((option) => option.id === activeProjectIdKey);
  const showHost = shouldShowIssueHost(entries, held);

  const unconfigured = groups.flatMap((group) =>
    group.tracker.configured
      ? []
      : [
          {
            key: `${group.tracker.tracker}:${group.tracker.host}`,
            text: `${group.tracker.host}: ${
              group.tracker.detail === null
                ? gt("This tracker cannot be read.")
                : issueTrackerDetailText(group.tracker.detail, messages)
            }`,
          },
        ],
  );
  const errors = [
    ...(entries.length > 0 && list.error ? [list.error] : []),
    ...groups.flatMap((group) =>
      group.errors.map((error) => `${error.projectTitle}: ${error.message}`),
    ),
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
    void listRef.current?.scrollToOffset({ offset: -contentTopInset, animated: false });

  const patchAndResetPages = (patch: Parameters<typeof patchControls>[0]) => {
    patchControls(patch);
    setPages(new Map());
    scrollToTop();
  };

  const selectHostFilter = (nextHost: string | null) => {
    const matchingProject =
      nextHost === null ||
      selectedProjectOption?.host === null ||
      selectedProjectOption?.host === nextHost;
    patchAndResetPages({
      host: nextHost,
      ...(matchingProject ? {} : { projectId: null, projectEnvironmentId: null }),
    });
  };

  const selectProjectFilter = (optionId: string) => {
    const decoded = decodeIssueProjectOptionId(optionId);
    patchAndResetPages({
      projectId: decoded.projectId,
      projectEnvironmentId: decoded.environmentId,
    });
  };

  const openSourceControlSettings = () =>
    openSettings(navigation, "SettingsEnvironmentSourceControl");

  const headerMenu = useIssueHeaderMenu({
    controls,
    hostOptions,
    projectOptions,
    activeProjectIdKey,
    onPatch: patchAndResetPages,
    onSelectHost: selectHostFilter,
    onSelectProject: selectProjectFilter,
    onReset: () => {
      resetControls();
      setPages(new Map());
    },
    onOpenSearch: (kind) =>
      navigation.navigate("IssueFilterSearch", { kind, scopes: filterScopes }),
  });

  const content = (
    <View className={sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>
      <LegendList
        ref={listRef}
        data={entries}
        extraData={{ selectedKey, showHost }}
        keyExtractor={rowKey}
        estimatedItemSize={84}
        drawDistance={1_000}
        onEndReached={() => void loadMore()}
        onEndReachedThreshold={0.5}
        refreshControl={
          <RefreshControl
            refreshing={list.isPending && (list.answers.length > 0 || !list.awaitingFirstAnswer)}
            onRefresh={list.refresh}
            progressViewOffset={Platform.OS === "ios" ? 60 : undefined}
          />
        }
        alwaysBounceVertical
        showsVerticalScrollIndicator={Platform.OS !== "android"}
        recycleItems
        renderScrollComponent={Platform.OS === "ios" ? NativeScrollView : undefined}
        contentInsetAdjustmentBehavior="never"
        contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
        initialScrollOffset={
          initialScrollOffset > 0 ? initialScrollOffset - contentTopInset : undefined
        }
        contentContainerStyle={{
          paddingBottom: Math.max(bottomSafeArea, workspace.bottomClearance),
        }}
        onScroll={(event) => {
          workspace.recordScrollOffset(
            "issues",
            Math.max(0, event.nativeEvent.contentOffset.y + contentTopInset),
          );
        }}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => (
          <IssueListRow
            item={item}
            onSelect={selectIssue}
            selected={selectedKey === rowKey(item)}
            sidebar={sidebar}
            showHost={showHost}
          />
        )}
        ListHeaderComponentStyle={{ zIndex: 1 }}
        ListHeaderComponent={
          <>
            <IssueListFilterBar
              sidebar={sidebar}
              query={tab.searchMode === "resting" ? "" : tab.query}
              controls={controls}
              hostOptions={hostOptions}
              projectOptions={projectOptions}
              activeProjectIdKey={activeProjectIdKey}
              selectedHostLabel={selectedHostOption?.label}
              selectedProjectLabel={selectedProjectOption?.label}
              filterScopes={filterScopes}
              onPatch={patchAndResetPages}
              onSelectHost={selectHostFilter}
              onSelectProject={selectProjectFilter}
              onApplyView={(view) => {
                applySavedView(view);
                setPages(new Map());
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
            <IssueListNotices
              unconfigured={unconfigured}
              errors={errors}
              onOpenSettings={openSourceControlSettings}
            />
          </>
        }
        ListFooterComponent={
          loadingMore ? (
            <View className="items-center py-5">
              <AppActivityIndicator
                colorClassName="accent-icon"
                accessibilityLabel={gt("Loading more issues")}
              />
            </View>
          ) : needsRetry ? (
            <View className="items-center gap-2 px-8 py-4">
              {moreFailure ? (
                <Text className="text-xs text-foreground-muted">{moreFailure}</Text>
              ) : null}
              <Button
                label={gt("Try again")}
                accessibilityLabel={gt("Retry loading more issues")}
                onPress={() => void loadMore(true)}
              />
            </View>
          ) : continuable.length > 0 ? (
            <View className="items-center py-4">
              <Button
                label={gt("Load more")}
                accessibilityLabel={gt("Load more issues")}
                onPress={() => void loadMore()}
              />
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          <IssueListEmptyState
            isPendingEmpty={list.awaitingFirstAnswer && list.answers.length === 0}
            listError={list.error}
            connectedCount={connected.length}
            capableCount={capable.length}
            environmentCount={environments.length}
            query={query}
            hasGroups={groups.length > 0}
            onOpenSettings={openSourceControlSettings}
          />
        }
      />
    </View>
  );
  return props.renderFrame ? props.renderFrame(headerMenu, content) : content;
}
