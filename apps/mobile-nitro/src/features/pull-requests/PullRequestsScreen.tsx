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

import type { RootRoutes } from "../../routes.ts";
import {
  type ForgeEnvironment,
  forgeEnvironmentsAtom,
  formatQueryError,
  type PullRequestListTarget,
  pullRequestListsAtom,
  pullRequests,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  Badge,
  FilterChips,
  LabelPills,
  ListMessage,
  SearchField,
  TextButton,
} from "../forge/ForgeUI.tsx";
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
  const navigation = useNavigation<StackNavigationProp<RootRoutes>>();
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
      <View layout={{ flexDirection: "row", gap: 12, paddingTop: 12, paddingBottom: 12 }}>
        <View layout={{ paddingTop: 2 }}>
          <Icon name={status.icon} size={18} color={toneColor(theme, status.tone)} />
        </View>
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontSize={16} fontWeight="semibold" color={theme.foreground} numberOfLines={2}>
            {entry.title}
          </Text>
          <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
            {`${entry.repository} #${entry.number}${entry.author ? ` · ${entry.author.login}` : ""} · ${relativeTime(entry.updatedAt, props.nowMs)}`}
          </Text>
          {badges.length > 0 ? (
            <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 2 }}>
              {badges.map((badge) => (
                <Badge
                  key={badge.label}
                  icon={badge.icon}
                  label={badge.label}
                  color={toneColor(theme, badge.tone)}
                />
              ))}
            </View>
          ) : null}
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

  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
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
      ...model.notices.map((message) => ({
        type: "notice" as const,
        key: `notice:${message}`,
        data: { message },
      })),
      ...(model.entries.length === 0
        ? [{ type: "message" as const, key: "message", data: model.emptyMessage }]
        : model.entries.map((entry) => ({
            type: "pullRequest" as const,
            key: `${entry.environmentId}:${pullRequestListKey(entry)}`,
            data: { entry, nowMs },
          }))),
      ...(model.hasMore && model.entries.length > 0
        ? [{ type: "more" as const, key: "more", data: { loading: model.loadingMore } }]
        : []),
    ]);
  }, [model, rows]);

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

  return (
    <LoadMoreContext.Provider value={() => setLimit(nextPullRequestListLimit)}>
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <View
          layout={{
            paddingTop: insets.top + 12,
            paddingLeft: 16,
            paddingRight: 16,
            paddingBottom: 10,
            gap: 10,
          }}
        >
          <Text fontSize={30} fontWeight="bold" color={theme.foreground}>
            Pull requests
          </Text>
          <SearchField
            placeholder="Search, or author:me label:bug"
            onSearch={(text) => {
              setQuery(text);
              setLimit(PR_LIST_PAGE_SIZE);
            }}
          />
          <FilterChips
            options={STATES}
            selected={state}
            onSelect={(value) => {
              setState(value);
              setLimit(PR_LIST_PAGE_SIZE);
            }}
          />
          <FilterChips
            options={INVOLVEMENT}
            selected={involvement}
            onSelect={(value) => {
              setInvolvement(value);
              setLimit(PR_LIST_PAGE_SIZE);
            }}
          />
        </View>
        <List
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={86}
          contentPadding={{ bottom: insets.bottom + 16 }}
          refreshControl={{ refreshing, onRefresh: refresh }}
          layout={{ flex: 1 }}
        />
      </View>
    </LoadMoreContext.Provider>
  );
}
