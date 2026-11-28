import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  PullRequestInvolvement,
  PullRequestListResult,
  PullRequestListState,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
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
  type ForgeEnvironment,
  forgeEnvironmentsAtom,
  formatQueryError,
  type PullRequestListTarget,
  pullRequestListsAtom,
  pullRequestStatsAtom,
  pullRequests,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { MenuChips } from "../../ui/MenuChips.tsx";
import { type FilterGroup, filterGroup, NavigationBar } from "../../ui/NavigationBar.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useForgeListTitle } from "../forge/forgeList.tsx";
import { useTheme } from "../../ui/theme.ts";
import { LabelPills, ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { relativeTime } from "../home/threadRowStatus.ts";
import { Icon } from "../../ui/Icon.tsx";
import {
  type EnvironmentPullRequestListEntry,
  mergePullRequestLists,
  nextPullRequestListLimit,
  PR_LIST_PAGE_SIZE,
  pullRequestListInput,
  pullRequestListKey,
} from "./pullRequestList.ts";
import { pullRequestListBadges, pullRequestStatus, toneColor } from "./pullRequestPresentation.ts";

type Rows = {
  chips: { readonly groups: ReadonlyArray<FilterGroup> };
  pullRequest: { readonly entry: EnvironmentPullRequestListEntry; readonly nowMs: number };
  notice: { readonly message: string };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
  more: { readonly loading: boolean };
};

const STATES: ReadonlyArray<{ value: PullRequestListState; label: string }> = [
  { value: "open", label: "Open" },
  { value: "merged", label: "Merged" },
  { value: "closed", label: "Closed" },
  { value: "all", label: "All" },
];
const INVOLVEMENT: ReadonlyArray<{ value: PullRequestInvolvement; label: string }> = [
  { value: "all", label: "Everyone" },
  { value: "reviewing", label: "Review requested" },
  { value: "authored", label: "Yours" },
];

function PullRequestRow(props: Rows["pullRequest"]) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { entry } = props;
  const status = pullRequestStatus(entry);
  const badges = pullRequestListBadges(entry);
  return (
    <Pressable
      onPress={() =>
        navigation.push("PullRequest", {
          environmentId: entry.environmentId,
          projectId: entry.projectId,
          host: entry.host,
          repository: entry.repository,
          number: entry.number,
          title: `#${entry.number}`,
        })
      }
      layout={{ paddingLeft: 16, paddingRight: 16 }}
      style={{ background: theme.screen }}
    >
      <View layout={{ flexDirection: "row", gap: 12, paddingTop: 10, paddingBottom: 10 }}>
        <View layout={{ paddingTop: 2 }}>
          <Icon name={status.icon} size={20} color={toneColor(theme, status.tone)} />
        </View>
        <View layout={{ flex: 1, gap: 4 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {entry.author?.avatarUrl ? (
              <RemoteImage url={entry.author.avatarUrl} size={16} />
            ) : null}
            <Text fontSize={12} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
              {`${entry.repository} #${entry.number}`}
            </Text>
            <Text fontSize={11} color={theme.tertiary}>
              {relativeTime(entry.updatedAt, props.nowMs)}
            </Text>
          </View>
          <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
            {entry.title}
          </Text>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View layout={{ flex: 1 }}>
              <LabelPills labels={entry.labels} limit={2} />
            </View>
            {badges.map((badge) => (
              <Icon
                key={badge.label}
                name={badge.icon}
                size={13}
                color={toneColor(theme, badge.tone)}
              />
            ))}
            {entry.additions || entry.deletions ? (
              <View layout={{ flexDirection: "row", gap: 3 }}>
                <Text fontSize={12} fontWeight="medium" color={toneColor(theme, "success")}>
                  {`+${(entry.additions ?? 0).toLocaleString()}`}
                </Text>
                <Text fontSize={12} fontWeight="medium" color={toneColor(theme, "danger")}>
                  {`−${(entry.deletions ?? 0).toLocaleString()}`}
                </Text>
              </View>
            ) : null}
          </View>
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
  pullRequest: ({ item }) => <PullRequestRow entry={item.data.entry} nowMs={item.data.nowMs} />,
  notice: ({ item }) => <Notice message={item.data.message} />,
  message: ({ item }) => (
    <ListMessage icon={item.data.icon} title={item.data.title} detail={item.data.detail} />
  ),
  more: ({ item }) => <MoreRow loading={item.data.loading} />,
};

type ListReads = ReadonlyArray<{
  readonly target: PullRequestListTarget;
  readonly result: AsyncResult.AsyncResult<PullRequestListResult, unknown>;
}>;

/** What the list shows for the reads it has: rows, notices, and the empty state. */
function listModel(
  lists: ListReads,
  environments: ReadonlyArray<ForgeEnvironment>,
  limit: number,
  query: string,
) {
  const serving = environments.filter((environment) => environment.pullRequests);
  const answers = lists.flatMap(({ target, result }) =>
    AsyncResult.isSuccess(result)
      ? [{ environmentId: target.environmentId, result: result.value }]
      : [],
  );
  const merged = mergePullRequestLists(answers, limit);
  const failures = lists.flatMap(({ target, result }) =>
    result._tag === "Failure"
      ? [
          `${environments.find((e) => e.environmentId === target.environmentId)?.label ?? "Environment"}: ${formatQueryError(result.cause)}`,
        ]
      : [],
  );
  const waiting = lists.some(({ result }) => result.waiting);
  const emptyMessage =
    serving.length === 0
      ? environments.length === 0
        ? {
            icon: "arrow.triangle.pull",
            title: "Connect an environment",
            detail: "Add an environment in Settings to browse its pull requests.",
          }
        : {
            icon: "arrow.triangle.pull",
            title: "No pull requests here",
            detail: environments.some((environment) => environment.connected)
              ? "Connected environments don't list pull requests."
              : "Reconnect an environment to load its pull requests.",
          }
      : waiting
        ? { icon: "ellipsis", title: "Loading pull requests", detail: "" }
        : failures.length === serving.length
          ? { icon: "exclamationmark.triangle", title: "Couldn't load pull requests", detail: "" }
          : {
              icon: "arrow.triangle.pull",
              title: query ? "No results" : "No matching pull requests",
              detail: "Pull requests from your environments' projects appear here.",
            };
  return {
    entries: merged.entries,
    notices: [...failures, ...merged.errors.map((error) => error.message)],
    emptyMessage,
    hasMore: merged.hasMore,
    // A larger limit re-reads the head, so the rows already shown stay until it lands.
    loadingMore: waiting && answers.length > 0,
  };
}

export function PullRequestsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const [state, setState] = useState<PullRequestListState>("open");
  const [involvement, setInvolvement] = useState<PullRequestInvolvement>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PR_LIST_PAGE_SIZE);
  const [refreshing, setRefreshing] = useState(false);

  const serving = environments.filter((environment) => environment.pullRequests);
  const input = pullRequestListInput({ state, involvement }, query, limit);
  const targetsKey = JSON.stringify(
    serving.map((environment) => ({ environmentId: environment.environmentId, input })),
  );
  const lists = useAtomValue(pullRequestListsAtom(targetsKey));
  const model = useMemo(
    () => listModel(lists, environments, limit, query),
    [environments, limit, lists, query],
  );

  // Stats for loaded rows the list answer left at zero, like apps/mobile's visible-row backfill.
  const statsKey = JSON.stringify(
    serving.flatMap(({ environmentId }) => {
      const refs = model.entries
        .filter(
          (entry) =>
            entry.environmentId === environmentId && entry.additions + entry.deletions === 0,
        )
        .slice(0, 100)
        .map(({ projectId, host, repository, number }) => ({
          projectId,
          host,
          repository,
          number,
        }));
      return refs.length > 0 ? [{ environmentId, input: { refs } }] : [];
    }),
  );
  const stats = useAtomValue(pullRequestStatsAtom(statsKey));
  const entries = useMemo(() => {
    if (stats.length === 0) return model.entries;
    const byKey = new Map(
      stats.map(({ environmentId, stat }) => [
        `${environmentId}:${stat.repository}#${stat.number}`,
        stat,
      ]),
    );
    return model.entries.map((entry) => {
      const stat = byKey.get(`${entry.environmentId}:${entry.repository}#${entry.number}`);
      return stat && entry.additions + entry.deletions === 0
        ? { ...entry, additions: stat.additions, deletions: stat.deletions }
        : entry;
    });
  }, [model.entries, stats]);

  const chipGroups = useMemo(
    () => [
      filterGroup("State", STATES, state, (value) => {
        setState(value);
        setLimit(PR_LIST_PAGE_SIZE);
      }),
      filterGroup("Involvement", INVOLVEMENT, involvement, (value) => {
        setInvolvement(value);
        setLimit(PR_LIST_PAGE_SIZE);
      }),
    ],
    [involvement, state],
  );
  const chipsKey = `${state}:${involvement}`;

  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        chips: (left, right) => left.key === right.key,
        pullRequest: (left, right) =>
          left.data.entry === right.data.entry &&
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
      ...(entries.length === 0
        ? [{ type: "message" as const, key: "message", data: model.emptyMessage }]
        : entries.map((entry) => ({
            type: "pullRequest" as const,
            key: `${entry.environmentId}:${pullRequestListKey(entry)}`,
            data: { entry, nowMs },
          }))),
      ...(model.hasMore && model.entries.length > 0
        ? [{ type: "more" as const, key: "more", data: { loading: model.loadingMore } }]
        : []),
    ]);
  }, [chipGroups, chipsKey, entries, model, rows]);

  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void Promise.all(
      serving.map(async ({ environmentId }) => {
        await runAtomCommand(
          appAtomRegistry,
          pullRequests.invalidate,
          { environmentId, input: {} },
          { reportFailure: false },
        );
        appAtomRegistry.refresh(pullRequests.list({ environmentId, input }));
      }),
    ).finally(() => setRefreshing(false));
  };

  const forgeTitle = useForgeListTitle("pulls");
  return (
    <LoadMoreContext.Provider value={() => setLimit(nextPullRequestListLimit)}>
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          title={forgeTitle}
          search={{
            debounceMs: 300,
            placeholder: "Search, or author:me label:bug",
            onChange: (text) => {
              setQuery(text);
              setLimit(PR_LIST_PAGE_SIZE);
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
            top: insets.top + 8,
            bottom: insets.bottom + 16,
          }}
          refreshControl={{ refreshing, onRefresh: refresh }}
          layout={{ flex: 1 }}
        />
      </View>
    </LoadMoreContext.Provider>
  );
}
