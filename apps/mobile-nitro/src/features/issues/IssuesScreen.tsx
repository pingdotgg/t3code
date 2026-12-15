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
} from "@t3tools/client-runtime/issue-list";
import { issueBrowseTeams } from "@t3tools/client-runtime/issue-browse";
import type { MergedIssueList } from "@t3tools/client-runtime/state/issues";
import { issueTrackerDetailText } from "@t3tools/client-runtime/state/issue-trackers";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  IssueInvolvement,
  IssueListInput,
  IssueListSort,
  IssueListState,
} from "@t3tools/contracts";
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
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { createListDataSource, List, type ListRenderers, View } from "nitro-ui-renderer";

import { type MessageResolver, m as mNow, useMessages } from "../../i18n/messages.ts";
import { useSelectedSplitDetail } from "../../navigation/rootNavigation.ts";
import { selectSplitDetail, useIsSplitExpanded, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  type ForgeEnvironment,
  forgeEnvironmentsAtom,
  issues,
  mergedIssueLists,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { mergedIssueTrackerConnections } from "../../state/sourceControl.ts";
import { environmentProjects } from "../../state/threads.ts";
import { ButtonChip, ChipRow, FilterMenuChip } from "../../ui/MenuChips.tsx";
import { filterGroup, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useForgeListTitle } from "../forge/forgeList.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  FORGE_LIST_SKELETON_ROWS,
  ForgeListMoreRow,
  ForgeListNotice,
  ForgeListRowSkeleton,
} from "../forge/ForgeListRow.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { SavedViewsChip } from "../forge/SavedViews.tsx";
import { IssueBrowseHome } from "./IssueBrowseScreen.tsx";
import { IssueListRow } from "./IssueListRow.tsx";
import { issueListFiltersAtom } from "./issueListFilters.ts";
import { issueViewMatches, type IssueSavedViewScope } from "./issueSavedViews.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

type Rows = {
  filters: { readonly node: ReactNode };
  issue: {
    readonly entry: EnvironmentIssueEntry;
    readonly nowMs: number;
    readonly selected: boolean;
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

function IssueRow(props: Rows["issue"]) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const { entry } = props;
  return (
    <IssueListRow
      entry={entry}
      nowMs={props.nowMs}
      selected={props.selected}
      onPress={() =>
        selectSplitDetail<DetailRoutes, "Issue">(navigation, splitRole, "Issue", {
          environmentId: entry.environmentId,
          projectId: entry.projectId,
          tracker: entry.tracker,
          host: entry.host,
          scope: entry.scope,
          issueKey: entry.key,
          title: entry.displayKey,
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
    <IssueRow entry={item.data.entry} nowMs={item.data.nowMs} selected={item.data.selected} />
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
  readonly environments: ReadonlyArray<ForgeEnvironment>;
  readonly projects: Parameters<typeof groupIssues>[2];
  readonly project: IssueProjectFilter | null;
  readonly query: string;
  readonly sort: IssueListSort;
  readonly resolve: MessageResolver;
}) {
  const { held, list, environments, project, query, sort, resolve: m } = input;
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
  const notices = [
    // An environment that failed while another answered: its issues are missing from the rows.
    ...(entries.length > 0 && list.error ? [list.error] : []),
    ...groups.flatMap((group) => [
      ...(group.tracker.configured
        ? []
        : [
            `${group.tracker.host}: ${group.tracker.detail === null ? m(msg("This tracker cannot be read.")) : issueTrackerDetailText(group.tracker.detail, m)}`,
          ]),
      ...group.errors.map((error) => `${error.projectTitle}: ${error.message}`),
    ]),
  ];
  const emptyMessage = list.error
    ? {
        icon: "exclamationmark.triangle",
        title: m(msg("Couldn't load issues")),
        detail: list.error,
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
    loadingFirst: list.isPending && list.answers.length === 0,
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
  const insets = useSafeArea("left", "right", "bottom");
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const [state, setState] = useState<IssueListState>("open");
  const [involvement, setInvolvement] = useState<IssueInvolvement>("all");
  const [project, setProject] = useState<IssueProjectFilter | null>(null);
  const [sort, setSort] = useState<IssueListSort>("updated");
  const [query, setQuery] = useState("");
  const [pulled, setPulled] = useState(false);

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
  // Off on every environment, git hosts are hidden and the tab opens on the Linear teams.
  const standaloneOnly =
    capable.length > 0 && capable.every((environment) => !environment.gitHostIssues);
  const [showList, setShowList] = useState(false);
  const browsingHome = standaloneOnly && !showList;
  const connections = useAtomValue(
    mergedIssueTrackerConnections.atom(
      capable
        .filter((environment) => environment.connected)
        .map((environment) => environment.environmentId),
    ),
  );
  const browseTeams = useMemo(
    () => issueBrowseTeams(connections.answers, projects),
    [connections.answers, projects],
  );
  // The teams page reads no listing, so none is fetched behind it.
  const targets = browsingHome
    ? []
    : capable
        .filter(
          (environment) =>
            environment.connected &&
            (project === null || environment.environmentId === project.environmentId),
        )
        .map((environment) => ({ environmentId: environment.environmentId, input }));
  const list = useAtomValue(mergedIssueLists.atom(targets));
  // The pull-to-refresh spinner follows the reads it started.
  if (pulled && !list.isPending) setPulled(false);

  const [pagesState, setPagesState] = useState<{
    readonly generation: number;
    readonly map: ReadonlyMap<EnvironmentId, HeldIssuePage>;
    readonly loadingMore: boolean;
  }>({ generation: 0, map: new Map(), loadingMore: false });
  const listKey = JSON.stringify(targets);
  // The label and assignee filters change on their picker screen; pages past the head go with them.
  const filtersKey = JSON.stringify([labels, assignee?.login ?? null]);
  const [pagesScope, setPagesScope] = useState({ filtersKey, listKey });
  if (pagesScope.filtersKey !== filtersKey || pagesScope.listKey !== listKey) {
    setPagesScope({ filtersKey, listKey });
    setPagesState((current) => ({
      generation: current.generation + 1,
      map: new Map(),
      loadingMore: false,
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
    () => holdIssuePages(list.answers, pagesState.map, listKey),
    [list.answers, pagesState.map, listKey],
  );
  const continuable = [...held].filter(([, page]) => Object.keys(page.nextCursors).length > 0);

  const loadMore = (retry: boolean) => {
    if (pagesState.loadingMore || continuable.length === 0) return;
    // A failed page waits for Try again rather than re-firing on every Load more.
    if (!retry && [...held.values()].some((page) => page.moreFailure)) return;
    const requestListKey = listKey;
    const requestGeneration = pagesState.generation;
    setPagesState((current) =>
      current.generation === requestGeneration ? { ...current, loadingMore: true } : current,
    );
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
      setPagesState((current) =>
        current.generation === requestGeneration
          ? {
              generation: current.generation,
              map: new Map([...held, ...loaded]),
              loadingMore: false,
            }
          : current,
      );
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
        environments,
        projects: scopedProjects,
        project,
        query,
        sort,
        resolve: m,
      }),
    [environments, held, list, m, project, query, scopedProjects, sort],
  );

  const resetPages = () =>
    setPagesState((current) => ({
      generation: current.generation + 1,
      map: new Map(),
      loadingMore: false,
    }));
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
          // The native search field keeps its text; the list follows the view's query.
          setQuery(view.query.trim());
          resetPages();
        }}
      />
      {browseTeams.length > 0 ? (
        <ButtonChip
          key="projects"
          chip={{
            id: "projects",
            label: m(msg("Projects")),
            icon: "folder.fill",
            onPress: () => {
              if (standaloneOnly) setShowList(false);
              else
                navigation.push(
                  "IssueBrowse",
                  browseTeams.length === 1 ? { team: browseTeams[0]! } : { teams: browseTeams },
                );
            },
          }}
        />
      ) : null}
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

  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        issue: (left, right) =>
          left.data.selected === right.data.selected &&
          left.data.entry.url === right.data.entry.url &&
          left.data.entry.updatedAt === right.data.entry.updatedAt &&
          left.data.entry.state.name === right.data.entry.state.name &&
          left.data.entry.title === right.data.entry.title &&
          left.data.entry.commentCount === right.data.entry.commentCount &&
          left.data.entry.labels.length === right.data.entry.labels.length &&
          Math.floor(left.data.nowMs / 60_000) === Math.floor(right.data.nowMs / 60_000),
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
    const nowMs = Date.now();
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
              nowMs,
              selected: selectedIssueKey === `${entry.environmentId}:${entry.scope}:${entry.key}`,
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
              data: { loading: pagesState.loadingMore, failure: model.moreFailure },
            },
          ]
        : []),
    ]);
  });

  const refresh = () => {
    if (pulled || targets.length === 0) return;
    setPulled(true);
    resetPages();
    mergedIssueLists.refresh(appAtomRegistry, targets, "manual");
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
          {...(browsingHome
            ? {}
            : {
                search: {
                  debounceMs: 300,
                  placeholder: m(msg("Search issues")),
                  onChange: (text: string) => {
                    setQuery(text.trim());
                    resetPages();
                  },
                },
              })}
        />
        {browsingHome ? (
          <IssueBrowseHome
            teams={browseTeams}
            pending={connections.isPending}
            error={connections.error}
            header={
              <ChipRow>
                <ButtonChip
                  chip={{
                    id: "issue-list",
                    label: m(msg("Issue list")),
                    icon: "line.3.horizontal",
                    onPress: () => setShowList(true),
                  }}
                />
              </ChipRow>
            }
          />
        ) : (
          <List
            dataSource={rows}
            renderers={renderers}
            estimatedItemSize={86}
            contentPadding={{
              left: insets.left,
              right: insets.right,
              top: 0,
              bottom: Platform.OS === "android" ? insets.bottom + 88 : 16,
            }}
            refreshControl={{ refreshing: pulled, onRefresh: refresh }}
            layout={{ flex: 1 }}
          />
        )}
      </View>
    </LoadMoreContext.Provider>
  );
}
