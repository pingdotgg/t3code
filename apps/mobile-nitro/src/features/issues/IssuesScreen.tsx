import { useAtomValue } from "@effect/atom-react";
import {
  continueIssuePage,
  type EnvironmentIssueEntry,
  groupIssues,
  type HeldIssuePage,
  holdIssuePages,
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
import {
  createListDataSource,
  List,
  type ListRenderers,
  Text,
  useSafeAreaInsets,
  View,
} from "react-nitro-renderer";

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
import { MenuChips } from "../../ui/MenuChips.tsx";
import { type FilterGroup, filterGroup, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useForgeListTitle } from "../forge/forgeList.tsx";
import { useTheme } from "../../ui/theme.ts";
import { LabelPills, ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { relativeTime } from "../home/threadRowStatus.ts";
import { toneColor } from "../pull-requests/pullRequestPresentation.ts";
import { issueStatus } from "./issuePresentation.ts";

type Rows = {
  chips: { readonly groups: ReadonlyArray<FilterGroup> };
  issue: { readonly entry: EnvironmentIssueEntry; readonly nowMs: number };
  notice: { readonly message: string };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
  more: { readonly loading: boolean };
};

const STATES: ReadonlyArray<{ value: IssueListState; label: string }> = [
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
  { value: "all", label: "All" },
];
const INVOLVEMENT: ReadonlyArray<{ value: IssueInvolvement; label: string }> = [
  { value: "all", label: "Everyone" },
  { value: "assigned", label: "Assigned" },
  { value: "authored", label: "Opened by you" },
  { value: "mentioned", label: "Mentioned" },
];
const SORTS: ReadonlyArray<{ value: IssueListSort; label: string }> = [
  { value: "updated", label: "Recently updated" },
  { value: "created", label: "Newest" },
];

const rowKey = (entry: EnvironmentIssueEntry) =>
  [entry.environmentId, entry.projectId, entry.host.toLowerCase(), entry.scope, entry.key].join(
    "\u0000",
  );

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
      layout={{ paddingLeft: 16, paddingRight: 16 }}
      style={{ background: theme.screen }}
    >
      <View layout={{ flexDirection: "row", gap: 12, paddingTop: 12, paddingBottom: 12 }}>
        <View layout={{ paddingTop: 2 }}>
          <Icon name={status.icon} size={18} color={toneColor(theme, status.tone)} />
        </View>
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontSize={16} fontWeight="semibold" color={theme.foreground} numberOfLines={2}>
            {entry.title}
          </Text>
          <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
            {`${entry.scope} ${entry.displayKey}${entry.author ? ` · ${entry.author.login}` : ""} · ${relativeTime(entry.updatedAt, props.nowMs)}${entry.commentCount > 0 ? ` · ${entry.commentCount} ${entry.commentCount === 1 ? "comment" : "comments"}` : ""}`}
          </Text>
          <LabelPills labels={entry.labels} limit={3} />
        </View>
      </View>
      <View layout={{ height: 1, marginLeft: 30 }} style={{ background: theme.separator }} />
    </Pressable>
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

const LoadMoreContext = createContext<() => void>(() => {});

function MoreRow(props: Rows["more"]) {
  const loadMore = useContext(LoadMoreContext);
  return <TextButton label="Load more" busy={props.loading} onPress={loadMore} />;
}

const renderers: ListRenderers<Rows> = {
  chips: ({ item }) => <MenuChips groups={item.data.groups} />,
  issue: ({ item }) => <IssueRow entry={item.data.entry} nowMs={item.data.nowMs} />,
  notice: ({ item }) => <Notice message={item.data.message} />,
  message: ({ item }) => (
    <ListMessage icon={item.data.icon} title={item.data.title} detail={item.data.detail} />
  ),
  more: ({ item }) => <MoreRow loading={item.data.loading} />,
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
    ...(list.error ? [list.error] : []),
    ...(moreFailure ? [moreFailure] : []),
    ...groups.flatMap((group) => [
      ...(group.tracker.configured
        ? []
        : [
            `${group.tracker.host}: ${group.tracker.detail === null ? "This tracker cannot be read." : issueTrackerDetailText(group.tracker.detail)}`,
          ]),
      ...group.errors.map((error) => `${error.projectTitle}: ${error.message}`),
    ]),
  ];
  const emptyMessage =
    capable.length === 0
      ? environments.length === 0
        ? {
            icon: "smallcircle.circle",
            title: "Connect an environment",
            detail: "Add an environment in Settings to browse its issues.",
          }
        : {
            icon: "smallcircle.circle",
            title: "No issues here",
            detail: environments.some((environment) => environment.connected)
              ? "Connected environments don't list issues."
              : "Reconnect an environment to load its issues.",
          }
      : reachable.length === 0
        ? { icon: "wifi.slash", title: "Environment offline", detail: "Reconnect to load issues." }
        : list.isPending
          ? { icon: "ellipsis", title: "Loading issues", detail: "" }
          : {
              icon: "smallcircle.circle",
              title: query ? "No results" : "No matching issues",
              detail: "Issues from your projects' trackers appear here.",
            };
  return {
    entries,
    notices,
    emptyMessage,
    continuable: [...held.values()].some((page) => Object.keys(page.nextCursors).length > 0),
  };
}

export function IssuesScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const [state, setState] = useState<IssueListState>("open");
  const [involvement, setInvolvement] = useState<IssueInvolvement>("all");
  const [sort, setSort] = useState<IssueListSort>("updated");
  const [query, setQuery] = useState("");
  const [pulled, setPulled] = useState(false);

  const input: IssueListInput = {
    state,
    involvement,
    limit: 50,
    ...(query ? { query } : {}),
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
  const [loadingMore, setLoadingMore] = useState(false);
  const held = useMemo(() => holdIssuePages(list.answers, pages), [list.answers, pages]);
  const continuable = [...held].filter(([, page]) => Object.keys(page.nextCursors).length > 0);

  const loadMore = () => {
    if (loadingMore || continuable.length === 0) return;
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
      filterGroup("Sort", SORTS, sort, (value) => {
        setSort(value);
        setPages(new Map());
      }),
    ],
    [involvement, sort, state],
  );
  const chipsKey = `${state}:${involvement}:${sort}`;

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
      ...(model.entries.length === 0
        ? [{ type: "message" as const, key: "message", data: model.emptyMessage }]
        : model.entries.map((entry) => ({
            type: "issue" as const,
            key: rowKey(entry),
            data: { entry, nowMs },
          }))),
      ...(model.continuable && model.entries.length > 0
        ? [{ type: "more" as const, key: "more", data: { loading: loadingMore } }]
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
            top: insets.top + 8,
            bottom: insets.bottom + 16,
          }}
          refreshControl={{ refreshing: pulled, onRefresh: refresh }}
          layout={{ flex: 1 }}
        />
      </View>
    </LoadMoreContext.Provider>
  );
}
