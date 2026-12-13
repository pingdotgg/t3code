import { useUiTranslation } from "../../lib/useUiTranslation";
import { usePaneRole } from "../../components/ui/Pane";
import { Button } from "../../components/ui/Button";
import {
  applyPullRequestFilterChange,
  parsePullRequestQuery,
  pullRequestMenuFilters,
  typedAuthorsConflict,
} from "@t3tools/client-runtime/pull-request-query";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { use, useMemo, useRef, useState, type ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Keyboard, Platform, Pressable, View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ROW_MIN_HEIGHT as ANDROID_ROW_MIN_HEIGHT } from "../../components/ui/listMetrics.android";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { SymbolView } from "../../components/ui/AppSymbol";
import { EmptyState } from "../../components/ui/EmptyState";
import { ANDROID_SHAPE } from "../../lib/designTokens";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { useWorkspaceState } from "../../state/workspace";
import { useProjects } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { PullRequestListRow } from "./PullRequestListRow";
import {
  PullRequestListFilters,
  usePullRequestListFilters,
  type PullRequestFilterMenu,
} from "./PullRequestListFilters";
import { SavedViewsMenu } from "../layout/workspace/SavedViewsMenu";
import { pullRequestViewMatches } from "./pullRequestSavedViews";
import { usePullRequestList } from "./usePullRequestList";
import { MeituanCodeSignInNotice } from "./MeituanCodeSignInNotice";
import {
  groupPullRequestLoadNotices,
  type PullRequestErrorNoticeItem,
  type PullRequestSignInNoticeItem,
  type PullRequestSimplifiedErrorItem,
} from "./pullRequestLoadNotices";
import { usePullRequestListControls } from "./usePullRequestListControls";
import { usePullRequestListActions } from "./usePullRequestListActions";
import {
  distinctIgnoringCase,
  filterPullRequestList,
  pullRequestListCoveredRepositories,
  pullRequestListFacets,
  pullRequestListInput,
  pullRequestListRowsAreEqual,
  scopedPullRequestListKey as pullRequestKey,
  type EnvironmentPullRequestListEntry,
  withoutScratchProjectScope,
  pullRequestProjectChoices,
} from "./pullRequestList";
import { useDebouncedValue } from "../../state/queries";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { useSearchScrollRestoration } from "../layout/workspace/useSearchScrollRestoration";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

function PullRequestListErrorsBanner(props: {
  readonly summary: string;
  readonly items: readonly PullRequestSimplifiedErrorItem[];
  readonly signInContent?: ReactNode;
}) {
  const t = useUiTranslation();
  const [expanded, setExpanded] = useState(false);
  const isAndroid = Platform.OS === "android";
  return (
    <View
      className={
        isAndroid
          ? "mx-3 mb-2 overflow-hidden bg-subtle/80"
          : "mx-3 mb-2 rounded-2xl bg-subtle/80 px-3.5 py-2.5"
      }
      style={isAndroid ? { borderRadius: ANDROID_SHAPE.medium } : undefined}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${props.summary}. ${t("Tap to view details")}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        // A long press selects the text; collapsing under that selection crashes Android's
        // smart-select animation, so it must not also count as a press.
        onLongPress={() => undefined}
        className={
          isAndroid
            ? "flex-row items-center gap-2.5 px-3.5 py-2 active:opacity-70"
            : "min-h-8 flex-row items-center gap-2.5 active:opacity-70"
        }
        style={isAndroid ? { minHeight: ANDROID_ROW_MIN_HEIGHT.control } : undefined}
      >
        <SymbolView
          name="exclamationmark.triangle"
          size={15}
          tintColorClassName="accent-icon-muted"
        />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          className="min-w-0 flex-1 text-xs font-t3-medium text-foreground-muted"
        >
          {props.summary}
        </Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={11}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {expanded ? (
        <View
          className={
            isAndroid
              ? "gap-2 border-t border-border-subtle px-3.5 py-2.5"
              : "mt-2 gap-1.5 border-t border-border-subtle pt-2"
          }
        >
          {props.signInContent}
          {props.items.map((item) => (
            <Text key={item.key} selectable className="text-xs text-foreground-muted">
              {item.label}: {item.message}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function PullRequestsScreen(
  props: {
    readonly sidebar?: boolean;
    readonly selectedPullRequestKey?: string | null;
    /**
     * Places the list under the Android toolbar. Its scope and sort share the list's controls.
     */
    readonly renderFrame?: (filters: PullRequestFilterMenu | null, list: ReactNode) => ReactNode;
  } = {},
) {
  const t = useUiTranslation();
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const primaryColumn = use(NativePrimaryColumnContext);
  const workspace = useWorkspaceTabControls()!;
  const tab = useWorkspaceTabsSelector((state) => state.tabs.pullRequests)!;
  const { environments } = useWorkspaceState();
  // Without providers, so a provider status check does not re-render the list.
  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  // UIKit insets the list by its column's safe area, which this context can report as 0.
  const columnSafeBottom = useNativeColumnLayoutMetrics()?.safeArea.bottom;
  const bottomSafeArea =
    Platform.OS === "ios" ? (columnSafeBottom ?? insets.bottom) : insets.bottom;
  const listRef = useRef<LegendListRef>(null);
  const [initialScrollOffset] = useState(() => workspace.getScrollOffset("pullRequests"));
  useSearchScrollRestoration(tab.searchMode, () => {
    void listRef.current?.scrollToOffset({
      offset: tab.scrollOffset - contentTopInset,
      animated: false,
    });
  });
  const maintainVisiblePosition = {
    data: tab.searchMode === "resting",
    shouldRestorePosition: () => workspace.getScrollOffset("pullRequests") > 0,
  };
  const debouncedQuery = useDebouncedValue(tab.query.trim(), 180);
  const query = tab.searchMode === "resting" ? "" : debouncedQuery;
  const typedQuery = tab.searchMode === "resting" ? "" : tab.query;
  const listControls = usePullRequestListControls();
  const selectedEnvironmentId = listControls.environmentId;
  const environmentId = environments.some((item) => item.environmentId === selectedEnvironmentId)
    ? selectedEnvironmentId
    : null;
  const selectDetail = useSelectWorkspaceDetail();
  const selectPullRequest = (item: EnvironmentPullRequestListEntry) => {
    Keyboard.dismiss();
    const params = {
      environmentId: String(item.environmentId),
      projectId: String(item.projectId),
      repository: item.repository,
      number: item.number,
      host: item.host,
      initialSummary: item,
    };
    selectDetail({ name: "PullRequest", params });
  };
  const allProjects = useProjects();
  const savedControls = listControls.controlsFor(environmentId);
  const controls = useMemo(
    () => withoutScratchProjectScope(savedControls, allProjects),
    [allProjects, savedControls],
  );
  const targets = useMemo(
    () =>
      environments
        .filter(
          (environment) =>
            configs.get(environment.environmentId) !== undefined &&
            (environmentId === null || environment.environmentId === environmentId) &&
            (!controls.projectEnvironmentId ||
              environment.environmentId === controls.projectEnvironmentId),
        )
        .sort((left, right) => left.environmentId.localeCompare(right.environmentId))
        .map((environment) => ({
          environmentId: environment.environmentId,
          input: pullRequestListInput(controls, query),
        })),
    [environments, environmentId, configs, controls, query],
  );
  const result = usePullRequestList(targets);
  const connectedTargets = targets.filter((target) =>
    environments.some(
      (environment) =>
        environment.environmentId === target.environmentId &&
        environment.connectionState === "connected",
    ),
  );
  const { actions, select, busyKey } = usePullRequestListActions(
    connectedTargets.map((target) => target.environmentId),
    result.updateEntry,
  );
  const paneRole = usePaneRole();
  const sidebar = props.sidebar === true || (primaryColumn !== null && paneRole === "sidebar");
  const selectedKey = props.selectedPullRequestKey ?? primaryColumn?.selectedPullRequestKey;
  const connectedKey = connectedTargets.map((target) => target.environmentId).join("\n");
  const connectedEnvironmentIds = useMemo(
    () => new Set(connectedKey ? connectedKey.split("\n") : []),
    [connectedKey],
  );
  const coveredRepositories = useMemo(
    () =>
      pullRequestListCoveredRepositories(
        result.answeredHeads,
        allProjects,
        connectedEnvironmentIds,
      ),
    [result.answeredHeads, allProjects, connectedEnvironmentIds],
  );
  const entries = useMemo(
    () =>
      filterPullRequestList(
        result.entries,
        controls,
        result.data?.viewers ?? {},
        query,
        result.data.localSearchHosts,
        connectedEnvironmentIds,
        coveredRepositories,
      ),
    [result.entries, controls, query, result.data, connectedEnvironmentIds, coveredRepositories],
  );
  const facets = pullRequestListFacets(result.entries);
  // Track the entries array itself, not the facets derived from it: `pullRequestListFacets`
  // returns a fresh object on every render, so comparing against it never settled and React
  // aborted with "Too many re-renders". The entries reference only changes when the data does.
  const [knownFacets, setKnownFacets] = useState({
    environmentId,
    source: result.entries,
    ...facets,
  });
  if (knownFacets.environmentId !== environmentId || knownFacets.source !== result.entries) {
    setKnownFacets((previous) => ({
      source: result.entries,
      environmentId,
      authors: distinctIgnoringCase([
        ...(previous.environmentId === environmentId ? previous.authors : []),
        ...facets.authors,
      ]).sort(),
      labels: distinctIgnoringCase([
        ...(previous.environmentId === environmentId ? previous.labels : []),
        ...facets.labels,
      ]).sort(),
      labelColors: {
        ...facets.labelColors,
        ...(previous.environmentId === environmentId ? previous.labelColors : {}),
      },
    }));
  }
  const labelColors =
    knownFacets.environmentId === environmentId ? knownFacets.labelColors : facets.labelColors;
  const projects = pullRequestProjectChoices(allProjects, {
    environmentId,
    controls,
    environmentLabels: new Map(
      environments.map((item) => [item.environmentId, item.environmentLabel]),
    ),
    servesPullRequests: (id) => configs.get(id)?.environment.capabilities.pullRequests === true,
  });
  const filters = usePullRequestListFilters({
    environments: environments.map((item) => ({
      id: String(item.environmentId),
      label: item.environmentLabel,
    })),
    environmentId,
    onEnvironmentChange: listControls.setEnvironmentId,
    value: {
      ...controls,
      filters: pullRequestMenuFilters(parsePullRequestQuery(typedQuery).filters, controls.filters),
    },
    hidesAuthor: typedAuthorsConflict(parsePullRequestQuery(typedQuery).filters),
    onChange: (next, reset) => {
      const update = applyPullRequestFilterChange(
        typedQuery,
        controls.filters,
        next.filters,
        reset,
      );
      listControls.setControls(environmentId, { ...next, filters: update.filters });
      if (update.query !== typedQuery)
        workspace.dispatch({ type: "query", tab: "pullRequests", query: update.query });
      void listRef.current?.scrollToOffset({
        offset: -contentTopInset,
        animated: false,
      });
    },
    authors: knownFacets.environmentId === environmentId ? knownFacets.authors : facets.authors,
    labels: knownFacets.environmentId === environmentId ? knownFacets.labels : facets.labels,
    labelColors,
    projects,
    onSearch: (kind) =>
      navigation.navigate("PullRequestFilterSearch", {
        kind,
        environmentId,
        environmentIds: targets.map((target) => String(target.environmentId)),
        suggestions: knownFacets.environmentId === environmentId ? knownFacets[kind] : facets[kind],
        labelColors,
      }),
  });
  const signInItems: PullRequestSignInNoticeItem[] = [...result.meituanSignIns].map(
    ([id, issue]) => ({
      environmentId: id,
      issue,
      environmentLabel:
        targets.length > 1
          ? environments.find((environment) => environment.environmentId === id)?.environmentLabel
          : undefined,
      connected: connectedEnvironmentIds.has(id),
    }),
  );
  const errorItems: PullRequestErrorNoticeItem[] = (result.data?.errors ?? []).map((error) => ({
    key: `${error.environmentId} ${error.projectTitle} ${error.message}`,
    label:
      error.projectTitle ||
      environments.find((environment) => environment.environmentId === error.environmentId)
        ?.environmentLabel ||
      gt({ context: "fallback name for a server" })`Environment`,
    message: error.message,
    hasProject: Boolean(error.projectTitle),
  }));
  const noticesPlan = groupPullRequestLoadNotices({
    signIns: Platform.OS === "android" ? signInItems : [],
    errors: errorItems,
    t,
    resolve: m,
  });
  const hasCollapsedErrorBanner = noticesPlan.kind === "collapsed" && noticesPlan.errors.length > 0;
  const listNotices = (() => {
    if (Platform.OS === "android") {
      if (noticesPlan.kind === "empty") return null;
      if (noticesPlan.kind === "single-sign-in") {
        return (
          <MeituanCodeSignInNotice
            environmentId={noticesPlan.signIn.environmentId}
            issue={noticesPlan.signIn.issue}
            environmentLabel={noticesPlan.signIn.environmentLabel}
            connected={noticesPlan.signIn.connected}
            reload={result.reloadAfterMeituanSignIn}
          />
        );
      }
      return (
        <PullRequestListErrorsBanner
          key={JSON.stringify(targets)}
          summary={noticesPlan.summary}
          items={noticesPlan.errors}
          signInContent={
            noticesPlan.signIns.length > 0 ? (
              <View className="gap-2">
                {noticesPlan.signIns.map((signIn, index) => (
                  <View
                    key={signIn.environmentId}
                    className={index > 0 ? "border-t border-border-subtle/60 pt-2" : undefined}
                  >
                    <MeituanCodeSignInNotice
                      embedded
                      environmentId={signIn.environmentId}
                      issue={signIn.issue}
                      environmentLabel={signIn.environmentLabel}
                      connected={signIn.connected}
                      reload={result.reloadAfterMeituanSignIn}
                    />
                  </View>
                ))}
              </View>
            ) : undefined
          }
        />
      );
    }
    return (
      <>
        {signInItems.map((signIn) => (
          <MeituanCodeSignInNotice
            key={signIn.environmentId}
            environmentId={signIn.environmentId}
            issue={signIn.issue}
            environmentLabel={signIn.environmentLabel}
            connected={signIn.connected}
            reload={result.reloadAfterMeituanSignIn}
          />
        ))}
        {noticesPlan.kind === "collapsed" ? (
          <PullRequestListErrorsBanner
            key={JSON.stringify(targets)}
            summary={noticesPlan.summary}
            items={noticesPlan.errors}
          />
        ) : null}
      </>
    );
  })();
  const allTargetsOffline = targets.length > 0 && connectedTargets.length === 0;
  const emptyTitle =
    result.error && (!hasCollapsedErrorBanner || !allTargetsOffline)
      ? t("Couldn't load pull requests")
      : allTargetsOffline
        ? t("Environment offline")
        : targets.length
          ? query
            ? t("No results")
            : t("No matching pull requests")
          : t("Connect an environment");
  const emptyDetail = result.error
    ? hasCollapsedErrorBanner
      ? allTargetsOffline
        ? t("Reconnect to load pull requests that aren't saved on this device.")
        : t("Check the connection to this environment and try again.")
      : result.error
    : allTargetsOffline
      ? t("Reconnect to load pull requests that aren't saved on this device.")
      : targets.length
        ? t("Pull requests from the selected environments' projects appear here.")
        : t("Add an environment in Settings to browse its pull requests.");
  const renderPullRequest = ({ item }: { readonly item: EnvironmentPullRequestListEntry }) => (
    <PullRequestListRow
      item={item}
      onSelect={selectPullRequest}
      getActions={actions}
      onAction={select}
      busy={busyKey === pullRequestKey(item)}
      selected={selectedKey === pullRequestKey(item)}
      sidebar={sidebar}
    />
  );
  const list = (
    <View className={sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>
      <LegendList
        ref={listRef}
        data={entries}
        extraData={`${selectedKey}:${busyKey}`}
        keyExtractor={pullRequestKey}
        itemsAreEqual={pullRequestListRowsAreEqual}
        estimatedItemSize={88}
        drawDistance={1_000}
        maintainVisibleContentPosition={result.continued ? maintainVisiblePosition : false}
        onEndReached={() => void result.loadMore()}
        onEndReachedThreshold={0.5}
        onViewableItemsChanged={result.onViewableItemsChanged}
        refreshControl={
          <RefreshControl
            refreshing={result.refreshing}
            onRefresh={() => void result.onRefresh()}
            // The list already accounts for the navigation header in its content inset.
            progressViewOffset={Platform.OS === "ios" ? 60 : undefined}
          />
        }
        alwaysBounceVertical
        // Android flashes a list's scrollbar whenever it becomes visible, which was every return
        // to this tab. The thread list shows none either.
        showsVerticalScrollIndicator={Platform.OS !== "android"}
        recycleItems
        renderScrollComponent={Platform.OS === "ios" ? NativeScrollView : undefined}
        contentInsetAdjustmentBehavior="never"
        contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
        // A plain offset: LegendList adds the list header to an index-based restore, which
        // landed every return one header lower.
        initialScrollOffset={
          initialScrollOffset > 0 ? initialScrollOffset - contentTopInset : undefined
        }
        contentContainerStyle={{
          paddingBottom: Math.max(bottomSafeArea, workspace.bottomClearance),
        }}
        onScroll={(event) => {
          workspace.recordScrollOffset(
            "pullRequests",
            Math.max(0, event.nativeEvent.contentOffset.y + contentTopInset),
          );
        }}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        renderItem={renderPullRequest}
        // Lifted above the rows so an iOS filter menu's dismissal morph is not covered.
        ListHeaderComponentStyle={{ zIndex: 1 }}
        ListHeaderComponent={
          <>
            <PullRequestListFilters
              sidebar={sidebar}
              savedViewsMenu={
                <SavedViewsMenu
                  read={(preferences) => preferences.pullRequestSavedViews}
                  write={(pullRequestSavedViews) => ({ pullRequestSavedViews })}
                  list="pullRequest"
                  suggestedName={
                    controls.involvement === "reviewing" ? gt`PRs Requesting My Review` : ""
                  }
                  matches={pullRequestViewMatches}
                  scope={{
                    environmentId,
                    controls,
                    query: tab.searchMode === "resting" ? "" : tab.query,
                  }}
                  onApply={async (view) => {
                    await listControls.applyView(view);
                    workspace.dispatch(
                      view.query.trim()
                        ? { type: "search", tab: "pullRequests" }
                        : { type: "cancel", tab: "pullRequests", scrollToTop: true },
                    );
                    workspace.dispatch({
                      type: "query",
                      tab: "pullRequests",
                      query: view.query.trim(),
                    });
                    void listRef.current?.scrollToOffset({
                      offset: Platform.OS === "ios" ? -insets.top : 0,
                      animated: false,
                    });
                  }}
                />
              }
              filters={filters}
            />
            {listNotices}
          </>
        }
        ListFooterComponent={
          result.loadingMore ? (
            <View className="items-center py-5">
              <AppActivityIndicator
                colorClassName="accent-icon"
                accessibilityLabel={t("Loading more pull requests")}
              />
            </View>
          ) : result.loadMoreError ? (
            <View className="items-center gap-2 px-8 py-4">
              <Text className="text-xs text-foreground-muted">{result.loadMoreError}</Text>
              <Button
                label={t("Try again")}
                accessibilityLabel={t("Retry loading more pull requests")}
                onPress={() => void result.loadMore(true)}
              />
            </View>
          ) : result.hasMore ? (
            // A filtered page can be too short to scroll, which leaves nothing to reach the end of.
            <View className="items-center py-4">
              <Button
                label={t("Load more")}
                accessibilityLabel={t("Load more pull requests")}
                onPress={() => void result.loadMore()}
              />
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          result.meituanSignIns.size > 0 && result.error === null ? null : result.isPending &&
            connectedTargets.length > 0 ? (
            <View className="items-center py-12">
              <AppActivityIndicator colorClassName="accent-icon" />
            </View>
          ) : (
            <View className="px-8 py-12">
              <EmptyState title={emptyTitle} detail={emptyDetail} variant="plain" />
            </View>
          )
        }
      />
    </View>
  );
  return props.renderFrame ? props.renderFrame(filters.headerMenu, list) : list;
}
