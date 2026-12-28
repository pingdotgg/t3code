import { useAtomValue } from "@effect/atom-react";
import {
  distinctIgnoringCase,
  filterPullRequestList,
  pullRequestListCoveredRepositories,
  pullRequestListFacets,
  pullRequestListReadAt,
  pullRequestListRowsAreEqual,
  pullRequestProjectChoices,
  pullRequestViewMatches,
  withoutScratchProjectScope,
} from "@t3tools/client-runtime/pull-request-list";
import {
  applyPullRequestFilterChange,
  parsePullRequestQuery,
  pullRequestMenuFilters,
  typedAuthorsConflict,
} from "@t3tools/client-runtime/pull-request-query";
import { updatedAgo } from "@t3tools/client-runtime/relative-time";
import { msg } from "gt-i18n";
import {
  createContext,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import {
  ListDataSource,
  List,
  type ListDataSourceConfig,
  type ListItem,
  type ListRenderers,
  View,
} from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { useSelectedSplitDetail } from "../../navigation/rootNavigation.ts";
import { useIsSplitExpanded, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { forgeEnvironmentsAtom } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { appReturningAtom, environmentProjects } from "../../state/threads.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { NavigationBar, useSearchField } from "../../ui/NavigationBar.tsx";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { isListScrolling, waitForScrollIdle } from "../../ui/uikit.ts";
import {
  FORGE_LIST_SKELETON_ROWS,
  ForgeListMoreRow,
  ForgeListNotice,
  ForgeListRowSkeleton,
} from "../forge/ForgeListRow.tsx";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { SavedViewsChip } from "../forge/SavedViews.tsx";
import { useForgeListTitle } from "../forge/forgeList.tsx";
import {
  type EnvironmentPullRequestListEntry,
  pullRequestListInput,
  pullRequestListKey,
  pullRequestListNotices,
} from "./pullRequestList.ts";
import { PullRequestListFilters, usePullRequestListFilters } from "./PullRequestListFilters.tsx";
import {
  pullRequestRowMenu,
  pullRequestRowsWritableAtom,
  openPullRequestReference,
  selectPullRequestRowAction,
} from "./pullRequestListActions.ts";
import { PullRequestListRow } from "./PullRequestListRow.tsx";
import { usePullRequestList, usePullRequestListRefresh } from "./usePullRequestList.ts";
import { usePullRequestListControls } from "./usePullRequestListControls.ts";

type Rows = {
  filters: Record<string, never>;
  pullRequest: {
    readonly entry: EnvironmentPullRequestListEntry;
    readonly selected: boolean;
  };
  notice: { readonly message: string };
  readAt: { readonly timestamp: string };
  message: {
    readonly icon: string;
    readonly title: string;
    readonly detail: string;
    readonly retry?: boolean;
  };
  retry: Record<string, never>;
  skeleton: { readonly index: number };
  more: { readonly loading: boolean; readonly error: string | null };
};

const FiltersBarContext = createContext<ReactNode>(null);

function FiltersRow() {
  return <>{useContext(FiltersBarContext)}</>;
}

const PullRequestRow = memo(function PullRequestRow(props: Rows["pullRequest"]) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const { entry } = props;
  const m = useMessages();
  const menuItems = () =>
    pullRequestRowMenu(
      entry,
      appAtomRegistry.get(pullRequestRowsWritableAtom(entry.environmentId)),
      m,
    );
  return (
    <ContextMenu
      items={menuItems}
      onSelect={(id) => selectPullRequestRowAction(navigation, entry, id, splitRole)}
    >
      <PullRequestListRow
        entry={entry}
        selected={props.selected}
        onPress={() => selectPullRequestRowAction(navigation, entry, "open", splitRole)}
      />
    </ContextMenu>
  );
});

const rowContent: NonNullable<ListDataSourceConfig<Rows>["isContentEqualByType"]> = {
  filters: () => true,
  pullRequest: (left, right) =>
    left.data.selected === right.data.selected &&
    pullRequestListRowsAreEqual(left.data.entry, right.data.entry),
  notice: (left, right) => left.data.message === right.data.message,
  readAt: (left, right) => left.data.timestamp === right.data.timestamp,
  message: (left, right) =>
    left.data.icon === right.data.icon &&
    left.data.title === right.data.title &&
    left.data.detail === right.data.detail &&
    left.data.retry === right.data.retry,
  retry: () => true,
  skeleton: (left, right) => left.data.index === right.data.index,
  more: (left, right) =>
    left.data.loading === right.data.loading && left.data.error === right.data.error,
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

const LoadMoreContext = createContext<{
  readonly loadMore: () => void;
  readonly retry: () => void;
  readonly refresh: () => void;
}>({ loadMore: () => {}, retry: () => {}, refresh: () => {} });

function MessageRow({ retry, ...message }: Rows["message"]) {
  const m = useMessages();
  const { refresh } = useContext(LoadMoreContext);
  return (
    <ListMessage
      {...message}
      {...(retry ? { actionLabel: m(msg("Try again")), onAction: refresh } : {})}
    />
  );
}

function ReadAtRow(props: Rows["readAt"]) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 8 }}>
      <RelativeTimeText
        timestamp={props.timestamp}
        sentence={updatedAgo}
        fontSize={12}
        color={theme.muted}
      />
    </View>
  );
}

function RetryRow() {
  const m = useMessages();
  const { refresh } = useContext(LoadMoreContext);
  return <TextButton label={m(msg("Try again"))} onPress={refresh} />;
}

function MoreRow(props: Rows["more"]) {
  const { loadMore, retry } = useContext(LoadMoreContext);
  return (
    <ForgeListMoreRow
      loading={props.loading}
      error={props.error}
      onLoadMore={loadMore}
      onRetry={retry}
    />
  );
}

const renderers: ListRenderers<Rows> = {
  filters: () => <FiltersRow />,
  pullRequest: ({ item }) => (
    <PullRequestRow entry={item.data.entry} selected={item.data.selected} />
  ),
  notice: ({ item }) => <ForgeListNotice message={item.data.message} />,
  readAt: ({ item }) => <ReadAtRow timestamp={item.data.timestamp} />,
  message: ({ item }) => <MessageRow {...item.data} />,
  retry: () => <RetryRow />,
  skeleton: ({ item }) => <ForgeListRowSkeleton index={item.data.index} />,
  more: ({ item }) => <MoreRow loading={item.data.loading} error={item.data.error} />,
};

export function PullRequestsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const selectedSplitDetail = useSelectedSplitDetail("PullRequests");
  const selectedPrKey =
    splitRole === "sidebar" &&
    selectedSplitDetail?.name === "PullRequest" &&
    typeof selectedSplitDetail.params.environmentId === "string" &&
    typeof selectedSplitDetail.params.repository === "string" &&
    typeof selectedSplitDetail.params.number === "number"
      ? `${selectedSplitDetail.params.environmentId}:${selectedSplitDetail.params.repository}:${selectedSplitDetail.params.number}`
      : null;
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const listControls = usePullRequestListControls();
  const [query, setQuery] = useState("");
  const searchField = useSearchField();

  const environmentId = environments.some(
    (environment) => environment.environmentId === listControls.environmentId,
  )
    ? listControls.environmentId
    : null;
  const controls = withoutScratchProjectScope(listControls.controlsFor(environmentId), allProjects);
  const serving = useMemo(
    () =>
      environments.filter(
        (environment) =>
          environment.pullRequests &&
          (environmentId === null || environment.environmentId === environmentId) &&
          (!controls.projectEnvironmentId ||
            environment.environmentId === controls.projectEnvironmentId),
      ),
    [controls.projectEnvironmentId, environmentId, environments],
  );
  const connectedIds = useMemo(
    () =>
      new Set(serving.filter((environment) => environment.connected).map((e) => e.environmentId)),
    [serving],
  );
  const input = useMemo(() => pullRequestListInput(controls, query), [controls, query]);
  const targets = useMemo(
    () => serving.map((environment) => ({ environmentId: environment.environmentId, input })),
    [input, serving],
  );
  const list = usePullRequestList(targets, environments);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  usePullRequestListRefresh(targets, focused && foreground);
  const listing = list.listing;
  const coveredRepositories = useMemo(
    () => pullRequestListCoveredRepositories(list.answeredHeads, allProjects, connectedIds),
    [allProjects, connectedIds, list.answeredHeads],
  );

  const entries = useMemo(
    () =>
      listing === null
        ? []
        : filterPullRequestList(
            listing.entries,
            controls,
            listing.viewers,
            query,
            listing.localSearchHosts,
            connectedIds,
            coveredRepositories,
          ),
    [connectedIds, controls, coveredRepositories, listing, query],
  );

  const readAt = useMemo(() => pullRequestListReadAt(entries), [entries]);

  // Labels and authors seen in this environment scope stay offered after the rows that carried
  // them filter away, like apps/mobile's known facets.
  const facets = useMemo(() => pullRequestListFacets(listing?.entries ?? []), [listing]);
  const [known, setKnown] = useState({ environmentId, source: listing, ...facets });
  if (known.environmentId !== environmentId || known.source !== listing) {
    const same = known.environmentId === environmentId;
    setKnown({
      environmentId,
      source: listing,
      authors: distinctIgnoringCase([...(same ? known.authors : []), ...facets.authors]).sort(),
      labels: distinctIgnoringCase([...(same ? known.labels : []), ...facets.labels]).sort(),
      labelColors: { ...facets.labelColors, ...(same ? known.labelColors : {}) },
    });
  }
  const shownFacets = known.environmentId === environmentId ? known : facets;

  const projects = pullRequestProjectChoices(allProjects, {
    environmentId,
    controls,
    environmentLabels: new Map(environments.map((item) => [item.environmentId, item.label])),
    servesPullRequests: (id) =>
      environments.find((environment) => environment.environmentId === id)?.pullRequests === true,
  });
  const filters = usePullRequestListFilters({
    environments: environments
      .filter((environment) => environment.pullRequests)
      .map((environment) => ({ id: environment.environmentId, label: environment.label })),
    environmentId,
    onEnvironmentChange: (next) => {
      void listControls.setEnvironmentId(next);
    },
    value: {
      ...controls,
      filters: pullRequestMenuFilters(parsePullRequestQuery(query).filters, controls.filters),
    },
    hidesAuthor: typedAuthorsConflict(parsePullRequestQuery(query).filters),
    onChange: (next, reset) => {
      const update = applyPullRequestFilterChange(query, controls.filters, next.filters, reset);
      void listControls.setControls(environmentId, { ...next, filters: update.filters });
      // The native search field keeps its text; the list follows the rewritten query.
      if (update.query !== query) setQuery(update.query);
    },
    authors: shownFacets.authors,
    labels: shownFacets.labels,
    projects,
    onSearch: (kind) =>
      navigation.push("PullRequestFilterSearch", {
        kind,
        environmentId,
        environmentIds: serving.map((environment) => environment.environmentId),
        suggestions: shownFacets[kind],
        labelColors: shownFacets.labelColors,
      }),
  });
  const filtersNode = (
    <PullRequestListFilters
      filters={filters}
      savedViewsMenu={
        <SavedViewsChip
          key="saved-views"
          list="pullRequest"
          matches={pullRequestViewMatches}
          scope={{ environmentId, controls, query }}
          suggestedName={
            controls.involvement === "reviewing" ? m(msg("PRs Requesting My Review")) : ""
          }
          onApply={(view) => {
            void listControls.applyView(view);
            setQuery(view.query.trim());
          }}
        />
      }
    />
  );

  // Show cached entries immediately even before an environment finishes reconnecting; only show
  // offline or skeleton states when there are no cached entries to display.
  const returning = useAtomValue(appReturningAtom);
  const emptyMessage = useMemo(
    () =>
      environments.length === 0
        ? {
            icon: "arrow.triangle.pull",
            title: m(msg("Connect an environment")),
            detail: m(msg("Add an environment in Settings to browse its pull requests.")),
          }
        : listing === null &&
            (list.waiting || (returning && serving.length > 0 && connectedIds.size === 0))
          ? null
          : serving.length === 0 || (listing === null && connectedIds.size === 0)
            ? {
                icon: "wifi.slash",
                title: m(msg("Environment offline")),
                detail: m(msg("Reconnect to load pull requests that aren't saved on this device.")),
              }
            : listing === null && list.failures.length > 0
              ? {
                  icon: "exclamationmark.triangle",
                  title: m(msg("Couldn't load pull requests")),
                  detail: list.failures.join("\n"),
                  retry: true,
                }
              : {
                  icon: "arrow.triangle.pull",
                  title: query ? m(msg("No results")) : m(msg("No matching pull requests")),
                  detail: m(
                    msg("Pull requests from the selected environments' projects appear here."),
                  ),
                },
    [
      connectedIds.size,
      environments.length,
      list.failures,
      list.waiting,
      listing,
      m,
      query,
      returning,
      serving.length,
    ],
  );
  // The notices name the projects that could not be read, so an empty list is not "no matches".
  const readFailed = connectedIds.size > 0 && (listing?.errors.length ?? 0) > 0;
  const notices = useMemo(
    () =>
      pullRequestListNotices(
        list.loadMoreError === null && listing !== null ? list.failures : [],
        listing?.errors ?? [],
      ),
    [list.failures, list.loadMoreError, listing],
  );

  const [rows] = useState(() => new ListDataSource<Rows>({ isContentEqualByType: rowContent }));

  // The native List owns its rows outside React; skip no-op snapshots and defer while scrolling.
  useEffect(() => {
    const next: Array<ListItem<Rows>> = [
      { type: "filters" as const, key: "filters", data: {} },
      ...notices.map((message) => ({
        type: "notice" as const,
        key: `notice:${message}`,
        data: { message },
      })),
      ...(readAt === null
        ? []
        : [{ type: "readAt" as const, key: "readAt", data: { timestamp: readAt } }]),
      ...(entries.length === 0
        ? emptyMessage === null
          ? FORGE_LIST_SKELETON_ROWS
          : readFailed
            ? [{ type: "retry" as const, key: "retry", data: {} }]
            : [{ type: "message" as const, key: "message", data: emptyMessage }]
        : entries.map((entry) => ({
            type: "pullRequest" as const,
            key: `${entry.environmentId}:${pullRequestListKey(entry)}`,
            data: {
              entry,
              selected:
                selectedPrKey === `${entry.environmentId}:${entry.repository}:${entry.number}`,
            },
          }))),
      // Filters can hide every row of a loaded page, so the footer follows the unfiltered listing.
      ...((list.hasMore || list.loadMoreError !== null) && listing !== null
        ? [
            {
              type: "more" as const,
              // Each page mounts a new footer, so one still in view asks for the next.
              key: `more:${listing.entries.length}:${list.loadMoreError === null ? "" : "error"}`,
              data: { loading: list.loadingMore, error: list.loadMoreError },
            },
          ]
        : []),
    ];
    const changed =
      rows.itemCount !== next.length ||
      next.some((item, index) => !sameListItem(rows.getItem(index), item));
    if (!changed) return;
    if (rows.itemCount > 0 && isListScrolling()) {
      let cancelled = false;
      void waitForScrollIdle().then(() => {
        if (!cancelled) rows.replaceData(next);
      });
      return () => {
        cancelled = true;
      };
    }
    rows.replaceData(next);
  }, [
    emptyMessage,
    entries,
    list.hasMore,
    list.loadMoreError,
    list.loadingMore,
    listing,
    notices,
    readAt,
    rows,
    readFailed,
    selectedPrKey,
  ]);

  const { loadMore, onRefresh, refreshing } = list;
  const loadMoreContext = useMemo(
    () => ({
      loadMore: () => loadMore(false),
      retry: () => loadMore(true),
      refresh: onRefresh,
    }),
    [loadMore, onRefresh],
  );
  const listBottomPadding = useListBottomPadding(24);
  const pullRequestsList = useMemo(
    () => (
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={86}
        contentPadding={{
          left: insets.left,
          right: insets.right,
          top: 0,
          bottom: listBottomPadding,
        }}
        refreshControl={{ refreshing, onRefresh }}
        layout={{ flex: 1 }}
      />
    ),
    [insets.left, insets.right, listBottomPadding, onRefresh, refreshing, rows],
  );

  const forgeTitle = useForgeListTitle("pulls");
  const splitExpanded = useIsSplitExpanded();
  const inSidebar = splitRole === "sidebar" && splitExpanded;
  return (
    <FiltersBarContext.Provider value={filtersNode}>
      <LoadMoreContext.Provider value={loadMoreContext}>
        <View layout={{ flex: 1 }} style={{ background: inSidebar ? theme.drawer : theme.screen }}>
          <NavigationBar
            title={forgeTitle}
            railCompose
            search={{
              debounceMs: 180,
              placeholder: m(msg`Search, or ${{ example: "author:me label:bug" }}`),
              onChange: (text) => {
                setQuery(text.trim());
              },
              field: searchField,
              onSubmit: (text) => {
                // Clearing the field reports the empty text, which resets the list.
                if (openPullRequestReference(navigation, text, splitRole)) searchField.setText("");
              },
            }}
            {...(Platform.OS === "android"
              ? { filters: { items: filters.more, onSelect: filters.select } }
              : {})}
          />
          {pullRequestsList}
        </View>
      </LoadMoreContext.Provider>
    </FiltersBarContext.Provider>
  );
}
