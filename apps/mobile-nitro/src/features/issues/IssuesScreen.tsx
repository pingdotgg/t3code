import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  continueIssuePage,
  type EnvironmentIssueEntry,
  groupIssues,
  type HeldIssuePage,
  holdIssuePages,
  issueFilterScopes,
  issueOrder,
  issueProjectChoiceKey,
  issueProjectChoices,
  type IssueProjectFilter,
  markOfflineIssuePages,
} from "@t3tools/client-runtime/issue-list";
import { issueKeyIncludesScope } from "@t3tools/client-runtime/issue-presentation";
import type { MergedIssueList } from "@t3tools/client-runtime/state/issues";
import { issueTrackerDetailText } from "@t3tools/client-runtime/state/issue-trackers";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  IssueInvolvement,
  IssueListInput,
  IssueListSort,
  IssueListState,
} from "@t3tools/contracts/issue";
import { msg, type Msg } from "gt-i18n";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { ListDataSource, List, type ListRenderers, Text, View } from "nitro-ui-renderer";

import { type MessageResolver, m as mNow, useMessages } from "../../i18n/messages.ts";
import { useSelectedSplitDetail } from "../../navigation/rootNavigation.ts";
import { selectSplitDetail, useIsSplitExpanded, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  type ForgeEnvironment,
  forgeEnvironmentsAtom,
  issues,
  formatQueryError,
  mergedIssueLists,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { appReturningAtom, environmentProjects } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { ButtonChip, ChipRow, FilterMenuChip } from "../../ui/MenuChips.tsx";
import { filterGroup, NavigationBar, useSearchField } from "../../ui/NavigationBar.tsx";
import { useForgeListTitle } from "../forge/forgeList.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  FORGE_LIST_SKELETON_ROWS,
  ForgeListMoreRow,
  ForgeListNotice,
  ForgeListRow,
  ForgeListRowSkeleton,
} from "../forge/ForgeListRow.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { SavedViewsChip } from "../forge/SavedViews.tsx";
import { toneColor } from "../pull-requests/pullRequestPresentation.ts";
import { issueListFiltersAtom } from "./issueListFilters.ts";
import { issueStatus } from "./issuePresentation.ts";
import { issueViewMatches, type IssueSavedViewScope } from "./issueSavedViews.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

type Rows = {
  filters: { readonly node: ReactNode };
  issue: {
    readonly entry: EnvironmentIssueEntry;
    readonly selected: boolean;
    readonly offline: boolean;
  };
  skeleton: { readonly index: number };
  notice: { readonly message: string };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
  more: { readonly loading: boolean; readonly failure: string | null };
};

const STATES: ReadonlyArray<{ value: IssueListState; label: string | Msg }> = [
  { value: "open", label: msg({ context: "issue state" })`Open` },
  { value: "closed", label: msg({ context: "issue state" })`Closed` },
  { value: "all", label: msg("All states") },
];
const INVOLVEMENT: ReadonlyArray<{ value: IssueInvolvement; label: string | Msg }> = [
  { value: "all", label: msg({ context: "issue filter" })`Everyone` },
  { value: "assigned", label: msg("Assigned to you") },
  { value: "authored", label: msg("Opened by you") },
  { value: "mentioned", label: msg("Mentioning you") },
];
const SORTS: ReadonlyArray<{ value: IssueListSort; label: string | Msg }> = [
  { value: "updated", label: msg("Recently updated") },
  { value: "created", label: msg({ context: "sort order" })`Newest` },
];

const rowKey = (entry: EnvironmentIssueEntry) =>
  [entry.environmentId, entry.projectId, entry.host.toLowerCase(), entry.scope, entry.key].join(
    "\u0000",
  );

/** apps/mobile's IssueListRow: state, author and key, title, two labels and the comment count. */
function IssueRow(props: Rows["issue"]) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const { entry } = props;
  const status = issueStatus(entry.state);
  const keyNamesScope = issueKeyIncludesScope(entry);
  return (
    <ForgeListRow
      icon={status.icon}
      iconColor={status.tone === "muted" ? theme.iconMuted : toneColor(theme, status.tone)}
      author={entry.author}
      scope={keyNamesScope ? entry.displayKey : entry.scope}
      {...(keyNamesScope ? {} : { number: entry.displayKey })}
      meta={
        props.offline ? (
          <Text fontSize={11} color={theme.tertiary} layout={{ flexShrink: 0, marginLeft: 6 }}>
            {m(msg({ context: "connection status" })`Offline`)}
          </Text>
        ) : undefined
      }
      updatedAt={entry.updatedAt}
      title={entry.title}
      labels={entry.labels}
      selected={props.selected}
      trailing={
        entry.commentCount > 0 ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              flexShrink: 0,
              marginLeft: 6,
            }}
          >
            <Icon name="bubble.left" size={12} color={theme.iconMuted} />
            <Text fontSize={11} color={theme.secondary}>
              {String(entry.commentCount)}
            </Text>
          </View>
        ) : undefined
      }
      onPress={() =>
        selectSplitDetail<DetailRoutes, "Issue">(navigation, splitRole, "Issue", {
          environmentId: entry.environmentId,
          projectId: entry.projectId,
          tracker: entry.tracker,
          host: entry.host,
          scope: entry.scope,
          issueKey: entry.key,
          title: entry.displayKey,
          url: entry.url,
        })
      }
    />
  );
}

const LoadMoreContext = createContext<(retry: boolean) => void>(() => {});

function MoreRow(props: Rows["more"]) {
  const loadMore = useContext(LoadMoreContext);
  return (
    <ForgeListMoreRow
      loading={props.loading}
      error={props.failure}
      onLoadMore={() => loadMore(false)}
      onRetry={() => loadMore(true)}
    />
  );
}

const renderers: ListRenderers<Rows> = {
  filters: ({ item }) => item.data.node,
  issue: ({ item }) => (
    <IssueRow entry={item.data.entry} selected={item.data.selected} offline={item.data.offline} />
  ),
  skeleton: ({ item }) => <ForgeListRowSkeleton index={item.data.index} />,
  notice: ({ item }) => <ForgeListNotice message={item.data.message} />,
  message: ({ item }) => (
    <ListMessage icon={item.data.icon} title={item.data.title} detail={item.data.detail} />
  ),
  more: ({ item }) => <MoreRow loading={item.data.loading} failure={item.data.failure} />,
};

/** What the list shows for the pages it holds: rows, notices, and the empty state. */
function issueListModel(input: {
  readonly held: ReadonlyMap<EnvironmentId, HeldIssuePage>;
  readonly list: MergedIssueList;
  readonly offlineList: MergedIssueList;
  readonly environments: ReadonlyArray<ForgeEnvironment>;
  readonly projects: Parameters<typeof groupIssues>[2];
  readonly project: IssueProjectFilter | null;
  readonly query: string;
  readonly sort: IssueListSort;
  /** The app was just opened, so a machine without a connection is probably connecting. */
  readonly returning: boolean;
  readonly resolve: MessageResolver;
}) {
  const { held, list, offlineList, environments, project, query, sort, resolve: m } = input;
  const capable = environments.filter((environment) => environment.issues);
  const reachable = capable.filter((environment) => environment.connected);
  const scopedCapable =
    project === null
      ? capable
      : capable.filter((environment) => environment.environmentId === project.environmentId);
  const scopedReachable =
    project === null
      ? reachable
      : reachable.filter((environment) => environment.environmentId === project.environmentId);
  const moreFailure = [...held.values()].find((page) => page.moreFailure)?.moreFailure ?? null;
  const groups = groupIssues(held, query, input.projects, sort);
  const entries = groups.flatMap((group) => group.rows).sort(issueOrder(sort));
  const error = list.failure === null ? null : formatQueryError(list.failure, m);
  const notices = [
    // An environment that failed while another answered: its issues are missing from the rows.
    ...(entries.length > 0 && error ? [error] : []),
    ...groups.flatMap((group) => [
      ...(group.tracker.configured
        ? []
        : [
            `${group.tracker.host}: ${group.tracker.detail === null ? m(msg("This tracker cannot be read.")) : issueTrackerDetailText(group.tracker.detail, m)}`,
          ]),
      ...group.errors.map((error) => `${error.projectTitle}: ${error.message}`),
    ]),
  ];
  const emptyMessage = error
    ? {
        icon: "exclamationmark.triangle",
        title: m(msg("Couldn't load issues")),
        detail: error,
      }
    : scopedReachable.length > 0
      ? {
          icon: "git.issue",
          title: query ? m(msg("No results")) : m(msg("No matching issues")),
          detail: m(msg("Issues from your environments' projects appear here.")),
        }
      : scopedCapable.length > 0
        ? {
            icon: "wifi.slash",
            title: m(msg("Environment offline")),
            detail: m(msg("Reconnect to load issues.")),
          }
        : project !== null && reachable.length > 0
          ? {
              icon: "git.issue",
              title: query ? m(msg("No results")) : m(msg("No matching issues")),
              detail: m(msg("Issues from your environments' projects appear here.")),
            }
          : capable.length > 0
            ? {
                icon: "wifi.slash",
                title: m(msg("Environment offline")),
                detail: m(msg("Reconnect to load issues.")),
              }
            : environments.length > 0
              ? {
                  icon: "git.issue",
                  title: m(msg("Issues unavailable")),
                  detail: m(msg("Update the environment's T3 Code server to browse issues.")),
                }
              : {
                  icon: "git.issue",
                  title: m(msg("Connect an environment")),
                  detail: m(msg("Add an environment in Settings to browse its issues.")),
                };
  return {
    entries,
    notices,
    emptyMessage,
    loadingFirst:
      (list.awaitingFirstAnswer && list.answers.length === 0) ||
      (offlineList.awaitingFirstAnswer && held.size === 0) ||
      (input.returning && scopedCapable.length > 0 && scopedReachable.length === 0),
    moreFailure,
    continuable: [...held.values()].some((page) => Object.keys(page.nextCursors).length > 0),
  };
}

const resolveOptions = <Value extends string>(
  options: ReadonlyArray<{ readonly value: Value; readonly label: string | Msg }>,
  m: MessageResolver,
) => options.map((option) => ({ value: option.value, label: m(option.label) }));

const label = <Value extends string>(
  options: ReadonlyArray<{ readonly value: Value; readonly label: string }>,
  value: Value,
) => options.find((option) => option.value === value)?.label ?? value;

export function IssuesScreen() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const listBottomPadding = useListBottomPadding(16);
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const [state, setState] = useState<IssueListState>("open");
  const [involvement, setInvolvement] = useState<IssueInvolvement>("all");
  const [project, setProject] = useState<IssueProjectFilter | null>(null);
  const [sort, setSort] = useState<IssueListSort>("updated");
  const [query, setQuery] = useState("");
  const searchField = useSearchField();
  const [pulledKey, setPulledKey] = useState<string | null>(null);

  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [{ labels, assignee }, setFilters] = useAtom(issueListFiltersAtom);
  const input: IssueListInput = {
    state,
    involvement,
    limit: 50,
    ...(project === null ? {} : { projectId: project.projectId }),
    ...(query ? { query } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(assignee === null ? {} : { assignee: assignee.login }),
    ...(sort === "updated" ? {} : { sort }),
  };
  const capable = environments.filter((environment) => environment.issues);
  const targets = capable
    .filter(
      (environment) => project === null || environment.environmentId === project.environmentId,
    )
    .map((environment) => ({ environmentId: environment.environmentId, input }));
  const connectedIds = useMemo(
    () => new Set(environments.filter((each) => each.connected).map((each) => each.environmentId)),
    [environments],
  );
  const connectedTargets = targets.filter((target) => connectedIds.has(target.environmentId));
  const list = useAtomValue(mergedIssueLists.atom(connectedTargets));
  const offlineTargets = targets.filter((target) => !connectedIds.has(target.environmentId));
  const offlineList = useAtomValue(mergedIssueLists.atom(offlineTargets));
  const returning = useAtomValue(appReturningAtom);
  const listKey = JSON.stringify(targets);
  // The pull-to-refresh spinner follows the reads it started, on the list it started on.
  if (pulledKey !== null && (pulledKey !== listKey || !list.isPending)) setPulledKey(null);

  const [pagesState, setPagesState] = useState<{
    readonly map: ReadonlyMap<EnvironmentId, HeldIssuePage>;
    readonly loading: ReadonlyMap<EnvironmentId, HeldIssuePage>;
  }>({ map: new Map(), loading: new Map() });
  // The label and assignee filters change on their picker screen; pages past the head go with them.
  const filtersKey = JSON.stringify([labels, assignee?.login ?? null]);
  const [pagesScope, setPagesScope] = useState({ filtersKey, listKey, connectedIds });
  const sameList = pagesScope.filtersKey === filtersKey && pagesScope.listKey === listKey;
  if (!sameList || pagesScope.connectedIds !== connectedIds) {
    setPagesScope({ filtersKey, listKey, connectedIds });
    const stays = ([id]: readonly [EnvironmentId, HeldIssuePage]) =>
      sameList && (!connectedIds.has(id) || pagesScope.connectedIds.has(id));
    setPagesState((current) => ({
      map: new Map([...current.map].filter(stays)),
      loading: new Map([...current.loading].filter(stays)),
    }));
  }
  const activeListKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeListKey.current = listKey;
    return () => {
      activeListKey.current = null;
    };
  }, [listKey]);
  const held = useMemo(
    () =>
      markOfflineIssuePages(
        holdIssuePages(
          [...list.answers, ...offlineList.answers].sort(([left], [right]) =>
            left.localeCompare(right),
          ),
          pagesState.map,
          listKey,
        ),
        (environmentId) => connectedIds.has(environmentId),
      ),
    [connectedIds, list.answers, listKey, offlineList.answers, pagesState.map],
  );
  const continuable = [...held].filter(([, page]) => Object.keys(page.nextCursors).length > 0);

  const loadingMore = [...pagesState.loading.keys()].some((id) => connectedIds.has(id));

  const loadMore = (retry: boolean) => {
    if (loadingMore || continuable.length === 0) return;
    // A failed page waits for Try again rather than re-firing on every Load more.
    if (!retry && [...held.values()].some((page) => page.moreFailure)) return;
    const requestListKey = listKey;
    const asked = new Map(continuable);
    setPagesState((current) => ({
      ...current,
      loading: new Map([...current.loading, ...asked]),
    }));
    void Promise.all(
      continuable.map(async ([environmentId, page]) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          issues.listPage,
          { environmentId, input: { ...input, cursors: page.nextCursors } },
          { reportFailure: false },
        );
        const failure = commandError(result);
        return [
          environmentId,
          continueIssuePage(
            page,
            result._tag === "Success"
              ? result.value
              : { failure: failure ?? mNow(msg("The next page failed.")) },
          ),
        ] as const;
      }),
    ).then((loaded) => {
      if (activeListKey.current !== requestListKey) return;
      setPagesState((current) => ({
        map: new Map([
          ...current.map,
          ...loaded.filter(([id]) => current.loading.get(id) === asked.get(id)),
        ]),
        loading: new Map([...current.loading].filter(([id, page]) => page !== asked.get(id))),
      }));
    });
  };

  const scopedProjects = useMemo(
    () =>
      project === null
        ? projects
        : projects.filter(
            (candidate) =>
              candidate.environmentId === project.environmentId &&
              candidate.id === project.projectId,
          ),
    [project, projects],
  );
  const model = useMemo(
    () =>
      issueListModel({
        held,
        list,
        offlineList,
        environments,
        projects: scopedProjects,
        project,
        query,
        sort,
        returning,
        resolve: m,
      }),
    [environments, held, list, m, offlineList, project, query, returning, scopedProjects, sort],
  );

  const resetPages = () => setPagesState({ map: new Map(), loading: new Map() });
  const filterScopes = issueFilterScopes(held, scopedProjects);
  const projectChoices = issueProjectChoices(projects, {
    environmentLabels: new Map(
      environments.map((environment) => [environment.environmentId, environment.label]),
    ),
    servesIssues: (id) =>
      environments.find((environment) => environment.environmentId === id)?.issues === true,
    selected: project,
  });
  const selectedProject =
    project === null
      ? undefined
      : projectChoices.find(
          (candidate) =>
            candidate.environmentId === project.environmentId && candidate.id === project.projectId,
        );
  const states = resolveOptions(STATES, m);
  const involvements = resolveOptions(INVOLVEMENT, m);
  const sorts = resolveOptions(SORTS, m);
  const stateGroup = filterGroup(
    m(msg({ context: "issue state filter" })`State`),
    states,
    state,
    (value) => {
      setState(value);
      resetPages();
    },
  );
  const involvementGroup = filterGroup(
    m(msg("Involvement")),
    involvements,
    involvement,
    (value) => {
      setInvolvement(value);
      resetPages();
    },
  );
  const projectGroup = filterGroup(
    m(msg({ context: "filter menu" })`Project`),
    [
      { value: "", label: m(msg("All projects")) },
      ...projectChoices.map((candidate) => ({
        value: issueProjectChoiceKey(candidate.environmentId, candidate.id),
        label: candidate.title,
      })),
    ],
    project === null ? "" : issueProjectChoiceKey(project.environmentId, project.projectId),
    (value) => {
      if (value === "") {
        setProject(null);
      } else {
        const chosen = projectChoices.find(
          (candidate) => issueProjectChoiceKey(candidate.environmentId, candidate.id) === value,
        );
        setProject(chosen ? { environmentId: chosen.environmentId, projectId: chosen.id } : null);
      }
      resetPages();
    },
  );
  const sortGroup = filterGroup(
    m(msg({ context: "noun, sort order menu" })`Sort`),
    sorts,
    sort,
    (value) => {
      setSort(value);
      resetPages();
    },
  );
  // apps/mobile's issue filter row: saved views, state, involvement, project, labels, assignee, sort.
  const filtersNode = (
    <ChipRow>
      <SavedViewsChip<IssueSavedViewScope>
        list="issue"
        matches={issueViewMatches}
        scope={{
          query,
          state,
          involvement,
          sort,
          labels,
          assignee,
          projectId: project?.projectId,
          projectEnvironmentId: project?.environmentId,
        }}
        suggestedName={involvement === "assigned" ? m(msg("Issues Assigned to Me")) : ""}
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
          searchField.setText(viewQuery);
          setQuery(viewQuery);
          resetPages();
        }}
      />
      <FilterMenuChip
        label={label(states, state)}
        active={state !== "open"}
        accessibilityTitle={m(msg("Filter by state"))}
        items={stateGroup.items}
        onSelect={stateGroup.select}
      />
      <FilterMenuChip
        label={label(involvements, involvement)}
        active={involvement !== "all"}
        accessibilityTitle={m(msg("Filter by involvement"))}
        items={involvementGroup.items}
        onSelect={involvementGroup.select}
      />
      <FilterMenuChip
        label={selectedProject?.title ?? m(msg({ context: "filter menu" })`Project`)}
        active={project !== null}
        accessibilityTitle={m(msg("Filter by project"))}
        items={projectGroup.items}
        onSelect={projectGroup.select}
      />
      <ButtonChip
        chip={{
          id: "labels",
          label:
            labels.length === 0
              ? m(msg("Labels"))
              : labels.length === 1
                ? labels[0]!
                : m(msg`Labels ${{ count: labels.length }}`),
          active: labels.length > 0,
          onPress: () =>
            navigation.push("IssueFilterSearch", { kind: "labels", scopes: filterScopes }),
        }}
      />
      <ButtonChip
        chip={{
          id: "assignee",
          label: assignee === null ? m(msg("Assignee")) : (assignee.name ?? assignee.login),
          active: assignee !== null,
          onPress: () =>
            navigation.push("IssueFilterSearch", { kind: "assignee", scopes: filterScopes }),
        }}
      />
      <FilterMenuChip
        label={label(sorts, sort)}
        active={sort !== "updated"}
        accessibilityTitle={m(msg("Sort issues"))}
        items={sortGroup.items}
        onSelect={sortGroup.select}
      />
    </ChipRow>
  );

  const [rows] = useState(
    () =>
      new ListDataSource<Rows>({
        isContentEqualByType: {
          issue: (left, right) =>
            left.data.selected === right.data.selected &&
            left.data.offline === right.data.offline &&
            left.data.entry.url === right.data.entry.url &&
            left.data.entry.updatedAt === right.data.entry.updatedAt &&
            left.data.entry.state.name === right.data.entry.state.name &&
            left.data.entry.title === right.data.entry.title &&
            left.data.entry.commentCount === right.data.entry.commentCount &&
            left.data.entry.labels.length === right.data.entry.labels.length,
        },
      }),
  );

  const splitRole = useSplitRole();
  const route = useRoute();
  const selectedSplitDetail = useSelectedSplitDetail(
    route.name === "IssueList" ? "IssuesTab" : "PullRequests",
  );
  const selectedIssueKey =
    splitRole === "sidebar" &&
    selectedSplitDetail?.name === "Issue" &&
    typeof selectedSplitDetail.params.environmentId === "string" &&
    typeof selectedSplitDetail.params.scope === "string" &&
    typeof selectedSplitDetail.params.issueKey === "string"
      ? `${selectedSplitDetail.params.environmentId}:${selectedSplitDetail.params.scope}:${selectedSplitDetail.params.issueKey}`
      : null;

  // The native List owns its rows outside React.
  useEffect(() => {
    rows.replaceData([
      { type: "filters" as const, key: "filters", data: { node: filtersNode } },
      ...model.notices.map((message) => ({
        type: "notice" as const,
        key: `notice:${message}`,
        data: { message },
      })),
      ...(model.entries.length > 0
        ? model.entries.map((entry) => ({
            type: "issue" as const,
            key: rowKey(entry),
            data: {
              entry,
              selected: selectedIssueKey === `${entry.environmentId}:${entry.scope}:${entry.key}`,
              offline: !returning && !connectedIds.has(entry.environmentId),
            },
          }))
        : model.loadingFirst
          ? FORGE_LIST_SKELETON_ROWS
          : [{ type: "message" as const, key: "message", data: model.emptyMessage }]),
      ...(model.continuable && model.entries.length > 0
        ? [
            {
              type: "more" as const,
              // Each page mounts a new footer, so one still in view asks for the next.
              key: `more:${model.entries.length}:${model.moreFailure === null ? "" : "error"}`,
              data: { loading: loadingMore, failure: model.moreFailure },
            },
          ]
        : []),
    ]);
  });

  const refresh = () => {
    if (pulledKey !== null || connectedTargets.length === 0) return;
    setPulledKey(listKey);
    setPagesState((current) => ({
      map: new Map([...current.map].filter(([id]) => !connectedIds.has(id))),
      loading: new Map([...current.loading].filter(([id]) => !connectedIds.has(id))),
    }));
    mergedIssueLists.refresh(appAtomRegistry, connectedTargets, "manual");
  };

  const forgeTitle = useForgeListTitle("issues");
  const splitExpanded = useIsSplitExpanded();
  const inSidebar = splitRole === "sidebar" && splitExpanded;
  return (
    <LoadMoreContext.Provider value={loadMore}>
      <View layout={{ flex: 1 }} style={{ background: inSidebar ? theme.drawer : theme.screen }}>
        <NavigationBar
          title={forgeTitle}
          railCompose
          search={{
            debounceMs: 300,
            placeholder: m(msg("Search issues")),
            field: searchField,
            onChange: (text) => {
              setQuery(text.trim());
              resetPages();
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
            top: 0,
            bottom: listBottomPadding,
          }}
          refreshControl={{ refreshing: pulledKey !== null, onRefresh: refresh }}
          layout={{ flex: 1 }}
        />
      </View>
    </LoadMoreContext.Provider>
  );
}
