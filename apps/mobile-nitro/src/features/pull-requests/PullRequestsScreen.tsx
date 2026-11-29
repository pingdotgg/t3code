import { useAtomValue } from "@effect/atom-react";
import {
  distinctIgnoringCase,
  filterPullRequestList,
  pullRequestListFacets,
  pullRequestListRowsAreEqual,
  pullRequestProjectChoices,
  withoutScratchProjectScope,
} from "@t3tools/client-runtime/pull-request-list";
import {
  applyPullRequestFilterChange,
  parsePullRequestQuery,
  pullRequestMenuFilters,
} from "@t3tools/client-runtime/pull-request-query";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestListResult } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation } from "react-nitro-navigation";
import { createListDataSource, List, type ListRenderers, Text, View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import {
  type ForgeEnvironment,
  forgeEnvironmentsAtom,
  formatQueryError,
  type PullRequestListTarget,
  pullRequestListsAtom,
  pullRequestStatsAtom,
  pullRequests,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { useForgeListTitle } from "../forge/forgeList.tsx";
import {
  type EnvironmentPullRequestListEntry,
  mergePullRequestLists,
  nextPullRequestListLimit,
  PR_LIST_PAGE_SIZE,
  pullRequestListInput,
  pullRequestListKey,
} from "./pullRequestList.ts";
import { PullRequestListFilters, usePullRequestListFilters } from "./PullRequestListFilters.tsx";
import {
  pullRequestRowMenu,
  pullRequestRowsWritableAtom,
  selectPullRequestRowAction,
} from "./pullRequestListActions.ts";
import { PullRequestListRow, PullRequestListRowSkeleton } from "./PullRequestListRow.tsx";
import { PullRequestSavedViewsChip } from "./PullRequestSavedViews.tsx";
import { usePullRequestListControls } from "./usePullRequestListControls.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

type Rows = {
  filters: { readonly node: ReactNode };
  pullRequest: { readonly entry: EnvironmentPullRequestListEntry; readonly nowMs: number };
  notice: { readonly message: string };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
  skeleton: { readonly index: number };
  more: { readonly loading: boolean; readonly error: string | null };
};

function PullRequestRow(props: Rows["pullRequest"]) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { entry } = props;
  const writable = useAtomValue(pullRequestRowsWritableAtom(entry.environmentId));
  return (
    <ContextMenu
      items={pullRequestRowMenu(entry, writable)}
      onSelect={(id) => selectPullRequestRowAction(navigation, entry, id)}
    >
      <PullRequestListRow
        entry={entry}
        nowMs={props.nowMs}
        onPress={() => selectPullRequestRowAction(navigation, entry, "open")}
      />
    </ContextMenu>
  );
}

function Notice(props: Rows["notice"]) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <Icon name="exclamationmark.triangle" size={14} color={theme.warning} />
      <Text fontSize={13} color={theme.secondary} numberOfLines={3} layout={{ flex: 1 }}>
        {props.message}
      </Text>
    </View>
  );
}

const SKELETON_ROWS = Array.from({ length: 8 }, (_, index) => ({
  type: "skeleton" as const,
  key: `skeleton:${index}`,
  data: { index },
}));

const LoadMoreContext = createContext<{
  readonly loadMore: () => void;
  readonly retry: () => void;
}>({ loadMore: () => {}, retry: () => {} });

/** The list's footer: loads the next page when it scrolls into view, as apps/mobile's onEndReached. */
function MoreRow(props: Rows["more"]) {
  const theme = useTheme();
  const { loadMore, retry } = useContext(LoadMoreContext);
  const idle = !props.loading && props.error === null;
  // The native List mounts this cell as it nears the viewport; its key changes with each page.
  useEffect(() => {
    if (idle) loadMore();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per mounted footer, not per render
  }, []);
  if (props.error !== null)
    return (
      <View
        layout={{ alignItems: "center", gap: 4, paddingLeft: 32, paddingRight: 32, paddingTop: 12 }}
      >
        <Text fontSize={12} color={theme.secondary} numberOfLines={3} textAlign="center">
          {props.error}
        </Text>
        <TextButton label="Try again" onPress={retry} />
      </View>
    );
  // A filtered page can be too short to scroll, which leaves nothing to reach the end of.
  return <TextButton label="Load more" busy={props.loading} onPress={loadMore} />;
}

const renderers: ListRenderers<Rows> = {
  filters: ({ item }) => item.data.node,
  pullRequest: ({ item }) => <PullRequestRow entry={item.data.entry} nowMs={item.data.nowMs} />,
  notice: ({ item }) => <Notice message={item.data.message} />,
  message: ({ item }) => (
    <ListMessage icon={item.data.icon} title={item.data.title} detail={item.data.detail} />
  ),
  skeleton: ({ item }) => <PullRequestListRowSkeleton index={item.data.index} />,
  more: ({ item }) => <MoreRow loading={item.data.loading} error={item.data.error} />,
};

type ListReads = ReadonlyArray<{
  readonly target: PullRequestListTarget;
  readonly result: AsyncResult.AsyncResult<PullRequestListResult, unknown>;
}>;

type Listing = ReturnType<typeof mergePullRequestLists>;

/** The reads the list has, merged, with the failures that stopped any of them. */
function readModel(lists: ListReads, environments: ReadonlyArray<ForgeEnvironment>, limit: number) {
  const answers = lists.flatMap(({ target, result }) =>
    AsyncResult.isSuccess(result)
      ? [{ environmentId: target.environmentId, result: result.value }]
      : [],
  );
  const failures = lists.flatMap(({ target, result }) =>
    result._tag === "Failure"
      ? [
          `${environments.find((e) => e.environmentId === target.environmentId)?.label ?? "Environment"}: ${formatQueryError(result.cause)}`,
        ]
      : [],
  );
  return {
    listing: answers.length > 0 ? mergePullRequestLists(answers, limit) : null,
    failures,
    waiting: lists.some(({ result }) => result.waiting),
  };
}

export function PullRequestsScreen() {
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const listControls = usePullRequestListControls();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PR_LIST_PAGE_SIZE);
  const [refreshing, setRefreshing] = useState(false);

  const environmentId = environments.some(
    (environment) => environment.environmentId === listControls.environmentId,
  )
    ? listControls.environmentId
    : null;
  const controls = withoutScratchProjectScope(listControls.controlsFor(environmentId), allProjects);
  const serving = environments.filter(
    (environment) =>
      environment.pullRequests &&
      (environmentId === null || environment.environmentId === environmentId) &&
      (!controls.projectEnvironmentId ||
        environment.environmentId === controls.projectEnvironmentId),
  );
  const connectedIds = new Set(
    serving.filter((environment) => environment.connected).map((e) => e.environmentId),
  );
  const input = pullRequestListInput(controls, query, limit);
  const targetsKey = JSON.stringify(
    serving.map((environment) => ({ environmentId: environment.environmentId, input })),
  );
  // The scope without its page size: a longer head of the same list keeps the rows shown so far.
  const scopeKey = JSON.stringify([serving.map((e) => e.environmentId), { ...input, limit: 0 }]);
  const lists = useAtomValue(pullRequestListsAtom(targetsKey));
  const read = readModel(lists, environments, limit);
  // The last answered listing of this scope, keyed by the reads it came from so it is rebuilt
  // only when they change.
  const [held, setHeld] = useState<{ scopeKey: string; lists: unknown; listing: Listing } | null>(
    null,
  );
  if (read.listing !== null && (held?.scopeKey !== scopeKey || held.lists !== lists))
    setHeld({ scopeKey, lists, listing: read.listing });
  const listing = held?.scopeKey === scopeKey ? held.listing : null;
  // A longer head that failed keeps the rows shown and offers a retry in the footer.
  const loadMoreError =
    limit > PR_LIST_PAGE_SIZE && listing !== null && read.failures.length > 0
      ? read.failures.join("\n")
      : null;

  const filtered =
    listing === null
      ? []
      : filterPullRequestList(
          listing.entries,
          controls,
          listing.viewers,
          query,
          listing.localSearchHosts,
          connectedIds,
        );

  // Stats for loaded rows the list answer left at zero, like apps/mobile's visible-row backfill.
  const statsKey = JSON.stringify(
    serving.flatMap(({ environmentId: id }) => {
      const refs = filtered
        .filter((entry) => entry.environmentId === id && entry.additions + entry.deletions === 0)
        .slice(0, 100)
        .map(({ projectId, host, repository, number }) => ({
          projectId,
          host,
          repository,
          number,
        }));
      return refs.length > 0 ? [{ environmentId: id, input: { refs } }] : [];
    }),
  );
  const stats = useAtomValue(pullRequestStatsAtom(statsKey));
  const statsByKey = new Map(
    stats.map(({ environmentId: id, stat }) => [`${id}:${stat.repository}#${stat.number}`, stat]),
  );
  const entries = filtered.map((entry) => {
    const stat = statsByKey.get(`${entry.environmentId}:${entry.repository}#${entry.number}`);
    return stat && entry.additions + entry.deletions === 0
      ? { ...entry, additions: stat.additions, deletions: stat.deletions }
      : entry;
  });

  // Labels and authors seen in this environment scope stay offered after the rows that carried
  // them filter away, like apps/mobile's known facets.
  const facets = pullRequestListFacets(listing?.entries ?? []);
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
  const resetPaging = () => setLimit(PR_LIST_PAGE_SIZE);
  const filters = usePullRequestListFilters({
    environments: environments
      .filter((environment) => environment.pullRequests)
      .map((environment) => ({ id: environment.environmentId, label: environment.label })),
    environmentId,
    onEnvironmentChange: (next) => {
      void listControls.setEnvironmentId(next);
      resetPaging();
    },
    value: {
      ...controls,
      filters: pullRequestMenuFilters(parsePullRequestQuery(query).filters, controls.filters),
    },
    onChange: (next) => {
      const update = applyPullRequestFilterChange(query, controls.filters, next.filters);
      void listControls.setControls(environmentId, { ...next, filters: update.filters });
      // The native search field keeps its text; the list follows the rewritten query.
      if (update.query !== query) setQuery(update.query);
      resetPaging();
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
        <PullRequestSavedViewsChip
          scope={{ environmentId, controls, query }}
          suggestedName={controls.involvement === "reviewing" ? "PRs Requesting My Review" : ""}
          onApply={(view) => {
            void listControls.applyView(view);
            setQuery(view.query.trim());
            resetPaging();
          }}
        />
      }
    />
  );

  const emptyMessage =
    environments.length === 0
      ? {
          icon: "arrow.triangle.pull",
          title: "Connect an environment",
          detail: "Add an environment in Settings to browse its pull requests.",
        }
      : serving.length === 0 || connectedIds.size === 0
        ? {
            icon: "arrow.triangle.pull",
            title: "Environment offline",
            detail: "Reconnect to load pull requests that aren't saved on this device.",
          }
        : read.waiting && listing === null
          ? null
          : listing === null && read.failures.length > 0
            ? {
                icon: "exclamationmark.triangle",
                title: "Couldn't load pull requests",
                detail: read.failures.join("\n"),
              }
            : {
                icon: "arrow.triangle.pull",
                title: query ? "No results" : "No matching pull requests",
                detail: "Pull requests from the selected environments' projects appear here.",
              };
  const notices = [
    ...(loadMoreError === null && listing !== null ? read.failures : []),
    ...(listing?.errors.map((error) => error.message) ?? []),
  ];
  const hasMore = listing?.hasMore === true;
  const loadingMore = read.waiting && read.listing === null && listing !== null;

  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        pullRequest: (left, right) =>
          pullRequestListRowsAreEqual(left.data.entry, right.data.entry) &&
          Math.floor(left.data.nowMs / 60_000) === Math.floor(right.data.nowMs / 60_000),
      },
    }),
  );

  // The native List owns its rows outside React.
  useEffect(() => {
    const nowMs = Date.now();
    rows.replaceData([
      { type: "filters" as const, key: "filters", data: { node: filtersNode } },
      ...notices.map((message) => ({
        type: "notice" as const,
        key: `notice:${message}`,
        data: { message },
      })),
      ...(entries.length === 0
        ? emptyMessage === null
          ? SKELETON_ROWS
          : [{ type: "message" as const, key: "message", data: emptyMessage }]
        : entries.map((entry) => ({
            type: "pullRequest" as const,
            key: `${entry.environmentId}:${pullRequestListKey(entry)}`,
            data: { entry, nowMs },
          }))),
      ...((hasMore || loadMoreError !== null) && entries.length > 0
        ? [
            {
              type: "more" as const,
              // Each page mounts a new footer, so one still in view asks for the next.
              key: `more:${limit}:${loadMoreError === null ? "" : "error"}`,
              data: { loading: loadingMore, error: loadMoreError },
            },
          ]
        : []),
    ]);
  });

  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void Promise.all(
      serving.map(async ({ environmentId: id }) => {
        await runAtomCommand(
          appAtomRegistry,
          pullRequests.invalidate,
          { environmentId: id, input: {} },
          { reportFailure: false },
        );
        appAtomRegistry.refresh(pullRequests.list({ environmentId: id, input }));
      }),
    ).finally(() => setRefreshing(false));
  };

  const loadMore = () => {
    if (!hasMore || read.waiting) return;
    setLimit(nextPullRequestListLimit);
  };
  const retry = () => {
    for (const { target, result } of lists)
      if (result._tag === "Failure") appAtomRegistry.refresh(pullRequests.list(target));
  };

  const forgeTitle = useForgeListTitle("pulls");
  return (
    <LoadMoreContext.Provider value={{ loadMore, retry }}>
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          title={forgeTitle}
          search={{
            debounceMs: 180,
            placeholder: "Search, or author:me label:bug",
            onChange: (text) => {
              setQuery(text.trim());
              resetPaging();
            },
          }}
        />
        <List
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={86}
          contentPadding={{
            left: insets.left,
            right: insets.right,
            top: 8,
            bottom: 16,
          }}
          refreshControl={{ refreshing, onRefresh: refresh }}
          layout={{ flex: 1 }}
        />
      </View>
    </LoadMoreContext.Provider>
  );
}
