import { useAtomValue } from "@effect/atom-react";
import {
  continueIssuePage,
  type EnvironmentIssueEntry,
  groupIssues,
  type HeldIssuePage,
  holdIssuePages,
  issueFilterScopes,
  issueOrder,
} from "@t3tools/client-runtime/issue-list";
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
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation } from "react-nitro-navigation";
import { createListDataSource, List, type ListRenderers, Text, View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  type ForgeEnvironment,
  forgeEnvironmentsAtom,
  issues,
  mergedIssueLists,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type ChipButton, MenuChips } from "../../ui/MenuChips.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { type FilterGroup, filterGroup, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useForgeListTitle } from "../forge/forgeList.tsx";
import { useTheme } from "../../ui/theme.ts";
import { LabelPills, ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { relativeTime } from "../home/threadRowStatus.ts";
import { toneColor } from "../pull-requests/pullRequestPresentation.ts";
import { issueListFiltersAtom } from "./issueListFilters.ts";
import { issueStatus } from "./issuePresentation.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

type Rows = {
  chips: { readonly groups: ReadonlyArray<FilterGroup | ChipButton> };
  issue: { readonly entry: EnvironmentIssueEntry; readonly nowMs: number };
  skeleton: Record<string, never>;
  notice: { readonly message: string };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
  more: { readonly loading: boolean; readonly failure: string | null };
};

const STATES: ReadonlyArray<{ value: IssueListState; label: string }> = [
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
  { value: "all", label: "All states" },
];
const INVOLVEMENT: ReadonlyArray<{ value: IssueInvolvement; label: string }> = [
  { value: "all", label: "Everyone" },
  { value: "assigned", label: "Assigned to you" },
  { value: "authored", label: "Opened by you" },
  { value: "mentioned", label: "Mentioning you" },
];
const NO_DATA: Record<string, never> = {};
const SORTS: ReadonlyArray<{ value: IssueListSort; label: string }> = [
  { value: "updated", label: "Recently updated" },
  { value: "created", label: "Newest" },
];

const rowKey = (entry: EnvironmentIssueEntry) =>
  [entry.environmentId, entry.projectId, entry.host.toLowerCase(), entry.scope, entry.key].join(
    "\u0000",
  );

/** apps/mobile's IssueListRow: state, author and key, title, two labels and the comment count. */
function IssueRow(props: Rows["issue"]) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { entry } = props;
  const status = issueStatus(entry.state);
  return (
    <Pressable
      onPress={() =>
        navigation.push("Issue", {
          environmentId: entry.environmentId,
          projectId: entry.projectId,
          tracker: entry.tracker,
          host: entry.host,
          scope: entry.scope,
          issueKey: entry.key,
          title: entry.displayKey,
        })
      }
      layout={{ flexDirection: "row", gap: 12, paddingLeft: 16, paddingRight: 16 }}
      style={{ background: theme.screen }}
    >
      <View layout={{ paddingTop: 10 }}>
        <Icon name={status.icon} size={20} color={toneColor(theme, status.tone)} />
      </View>
      <View layout={{ flex: 1 }}>
        <View layout={{ gap: 4, paddingTop: 10, paddingBottom: 10 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {entry.author?.avatarUrl ? (
              <RemoteImage url={entry.author.avatarUrl} size={16} />
            ) : null}
            <Text fontSize={12} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
              {/* A Linear key already names its team; a git host's number needs the repository. */}
              {entry.displayKey.startsWith(`${entry.scope}-`)
                ? entry.displayKey
                : `${entry.scope} ${entry.displayKey}`}
            </Text>
            <Text fontSize={11} color={theme.secondary}>
              {relativeTime(entry.updatedAt, props.nowMs)}
            </Text>
          </View>
          <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
            {entry.title}
          </Text>
          {entry.labels.length > 0 || entry.commentCount > 0 ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4 }}>
                <LabelPills labels={entry.labels} limit={2} />
                {entry.labels.length > 2 ? (
                  <Text fontSize={11} color={theme.secondary}>
                    {`+${entry.labels.length - 2}`}
                  </Text>
                ) : null}
              </View>
              {entry.commentCount > 0 ? (
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <Icon name="bubble.left" size={12} color={theme.iconMuted} />
                  <Text fontSize={11} color={theme.secondary}>
                    {String(entry.commentCount)}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
        <View layout={{ height: 1 }} style={{ background: theme.separator }} />
      </View>
    </Pressable>
  );
}

/** A list row's shape while the first page loads. */
function SkeletonRow() {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", gap: 12, paddingLeft: 16, paddingRight: 16 }}>
      <View
        layout={{ width: 20, height: 20, marginTop: 10 }}
        style={{ background: theme.subtle, cornerRadius: 10 }}
      />
      <View layout={{ flex: 1, gap: 8, paddingTop: 12, paddingBottom: 12 }}>
        <View
          layout={{ height: 10, width: 140 }}
          style={{ background: theme.subtle, cornerRadius: 4 }}
        />
        <View layout={{ height: 14 }} style={{ background: theme.subtle, cornerRadius: 4 }} />
        <View
          layout={{ height: 14, width: 200 }}
          style={{ background: theme.subtle, cornerRadius: 4 }}
        />
      </View>
    </View>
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

const LoadMoreContext = createContext<(retry: boolean) => void>(() => {});

function MoreRow(props: Rows["more"]) {
  const theme = useTheme();
  const loadMore = useContext(LoadMoreContext);
  if (props.failure !== null && !props.loading)
    return (
      <View
        layout={{ alignItems: "center", gap: 4, paddingTop: 12, paddingLeft: 32, paddingRight: 32 }}
      >
        <Text fontSize={12} color={theme.secondary} numberOfLines={0} textAlign="center">
          {props.failure}
        </Text>
        <TextButton label="Try again" onPress={() => loadMore(true)} />
      </View>
    );
  return <TextButton label="Load more" busy={props.loading} onPress={() => loadMore(false)} />;
}

const renderers: ListRenderers<Rows> = {
  chips: ({ item }) => <MenuChips groups={item.data.groups} />,
  issue: ({ item }) => <IssueRow entry={item.data.entry} nowMs={item.data.nowMs} />,
  skeleton: () => <SkeletonRow />,
  notice: ({ item }) => <Notice message={item.data.message} />,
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
  readonly query: string;
  readonly sort: IssueListSort;
}) {
  const { held, list, environments, query, sort } = input;
  const capable = environments.filter((environment) => environment.issues);
  const reachable = capable.filter((environment) => environment.connected);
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
            `${group.tracker.host}: ${group.tracker.detail === null ? "This tracker cannot be read." : issueTrackerDetailText(group.tracker.detail)}`,
          ]),
      ...group.errors.map((error) => `${error.projectTitle}: ${error.message}`),
    ]),
  ];
  const emptyMessage = list.error
    ? { icon: "exclamationmark.triangle", title: "Couldn't load issues", detail: list.error }
    : reachable.length > 0
      ? {
          icon: "smallcircle.circle",
          title: query ? "No results" : "No matching issues",
          detail: "Issues from your environments' projects appear here.",
        }
      : capable.length > 0
        ? { icon: "wifi.slash", title: "Environment offline", detail: "Reconnect to load issues." }
        : environments.length > 0
          ? {
              icon: "smallcircle.circle",
              title: "Issues unavailable",
              detail: "Update the environment's T3 Code server to browse issues.",
            }
          : {
              icon: "smallcircle.circle",
              title: "Connect an environment",
              detail: "Add an environment in Settings to browse its issues.",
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

export function IssuesScreen() {
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const [state, setState] = useState<IssueListState>("open");
  const [involvement, setInvolvement] = useState<IssueInvolvement>("all");
  const [sort, setSort] = useState<IssueListSort>("updated");
  const [query, setQuery] = useState("");
  const [pulled, setPulled] = useState(false);

  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { labels, assignee } = useAtomValue(issueListFiltersAtom);
  const input: IssueListInput = {
    state,
    involvement,
    limit: 50,
    ...(query ? { query } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(assignee === null ? {} : { assignee: assignee.login }),
    ...(sort === "updated" ? {} : { sort }),
  };
  const capable = environments.filter((environment) => environment.issues);
  const targets = capable
    .filter((environment) => environment.connected)
    .map((environment) => ({ environmentId: environment.environmentId, input }));
  const list = useAtomValue(mergedIssueLists.atom(targets));
  // The pull-to-refresh spinner follows the reads it started.
  if (pulled && !list.isPending) setPulled(false);

  const [pages, setPages] = useState<ReadonlyMap<EnvironmentId, HeldIssuePage>>(new Map());
  // The label and assignee filters change on their picker screen; pages past the head go with them.
  const filtersKey = JSON.stringify([labels, assignee?.login ?? null]);
  const [pagesFilters, setPagesFilters] = useState(filtersKey);
  if (pagesFilters !== filtersKey) {
    setPagesFilters(filtersKey);
    setPages(new Map());
  }
  const [loadingMore, setLoadingMore] = useState(false);
  const held = useMemo(() => holdIssuePages(list.answers, pages), [list.answers, pages]);
  const continuable = [...held].filter(([, page]) => Object.keys(page.nextCursors).length > 0);

  const loadMore = (retry: boolean) => {
    if (loadingMore || continuable.length === 0) return;
    // A failed page waits for Try again rather than re-firing on every Load more.
    if (!retry && [...held.values()].some((page) => page.moreFailure)) return;
    setLoadingMore(true);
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
              : { failure: failure ?? "The next page failed." },
          ),
        ] as const;
      }),
    ).then((loaded) => {
      setLoadingMore(false);
      setPages(new Map([...held, ...loaded]));
    });
  };

  const model = useMemo(
    () => issueListModel({ held, list, environments, projects, query, sort }),
    [environments, held, list, projects, query, sort],
  );

  const filterScopes = useMemo(() => issueFilterScopes(held, projects), [held, projects]);
  const chipGroups = useMemo(
    () => [
      filterGroup("State", STATES, state, (value) => {
        setState(value);
        setPages(new Map());
      }),
      filterGroup("Involvement", INVOLVEMENT, involvement, (value) => {
        setInvolvement(value);
        setPages(new Map());
      }),
      {
        id: "labels",
        label:
          labels.length === 0
            ? "Labels"
            : labels.length === 1
              ? labels[0]!
              : `Labels ${labels.length}`,
        onPress: () =>
          navigation.push("IssueFilterSearch", { kind: "labels", scopes: filterScopes }),
      },
      {
        id: "assignee",
        label: assignee === null ? "Assignee" : (assignee.name ?? assignee.login),
        onPress: () =>
          navigation.push("IssueFilterSearch", { kind: "assignee", scopes: filterScopes }),
      },
      filterGroup("Sort", SORTS, sort, (value) => {
        setSort(value);
        setPages(new Map());
      }),
    ],
    [assignee, filterScopes, involvement, labels, navigation, sort, state],
  );
  const chipsKey = `${state}:${involvement}:${sort}:${filtersKey}:${filterScopes.length}`;

  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        chips: (left, right) => left.key === right.key,
        issue: (left, right) =>
          left.data.entry.url === right.data.entry.url &&
          left.data.entry.updatedAt === right.data.entry.updatedAt &&
          left.data.entry.state.name === right.data.entry.state.name &&
          Math.floor(left.data.nowMs / 60_000) === Math.floor(right.data.nowMs / 60_000),
      },
    }),
  );

  // The native List owns its rows outside React.
  useEffect(() => {
    const nowMs = Date.now();
    rows.replaceData([
      { type: "chips" as const, key: `chips:${chipsKey}`, data: { groups: chipGroups } },
      ...model.notices.map((message) => ({
        type: "notice" as const,
        key: `notice:${message}`,
        data: { message },
      })),
      ...(model.entries.length > 0
        ? model.entries.map((entry) => ({
            type: "issue" as const,
            key: rowKey(entry),
            data: { entry, nowMs },
          }))
        : model.loadingFirst
          ? [0, 1, 2, 3, 4].map((index) => ({
              type: "skeleton" as const,
              key: `skeleton:${index}`,
              data: NO_DATA,
            }))
          : [{ type: "message" as const, key: "message", data: model.emptyMessage }]),
      ...(model.continuable && model.entries.length > 0
        ? [
            {
              type: "more" as const,
              key: "more",
              data: { loading: loadingMore, failure: model.moreFailure },
            },
          ]
        : []),
    ]);
  }, [chipGroups, chipsKey, loadingMore, model, rows]);

  const resetPages = () => setPages(new Map());
  const refresh = () => {
    if (pulled || targets.length === 0) return;
    setPulled(true);
    resetPages();
    mergedIssueLists.refresh(appAtomRegistry, targets, "manual");
  };

  const forgeTitle = useForgeListTitle("issues");
  return (
    <LoadMoreContext.Provider value={loadMore}>
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          title={forgeTitle}
          search={{
            debounceMs: 300,
            placeholder: "Search issues",
            onChange: (text) => {
              setQuery(text);
              resetPages();
            },
          }}
        />
        <List
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={80}
          contentPadding={{
            left: insets.left,
            right: insets.right,
            top: 8,
            bottom: 16,
          }}
          refreshControl={{ refreshing: pulled, onRefresh: refresh }}
          layout={{ flex: 1 }}
        />
      </View>
    </LoadMoreContext.Provider>
  );
}
