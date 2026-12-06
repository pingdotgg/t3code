import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { LegendList } from "@legendapp/list/react-native";
import {
  filterAndSortPullRequestListLines,
  linkedPullRequestRepositories,
  pullRequestListLines,
  resolveThreadPullRequestChains,
  type LinkedPullRequestSort,
  type LinkedPullRequestStateFilter,
} from "@t3tools/client-runtime/thread-pull-requests";
import { msg, useGT, useMessages, select, type Msg } from "gt-react-native";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import { useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, type TextInputInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SearchField } from "../../components/ui/SearchField";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { T3KeyboardCommands } from "../../native/T3KeyboardCommands";
import { useThreadSelection } from "../../state/use-thread-selection";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import {
  LinkedPullRequestRow,
  linkedPullRequestKey,
  useLinkedPullRequests,
} from "./LinkedPullRequestList";
import { useLinkedPullRequestActions } from "./useLinkedPullRequestActions";

const STATE_OPTIONS: ReadonlyArray<{
  readonly value: LinkedPullRequestStateFilter;
  readonly label: string | Msg;
}> = [
  { value: "all", label: msg("All states") },
  { value: "open", label: msg({ context: "pull request state filter" })`Open` },
  { value: "draft", label: msg({ context: "pull request state filter" })`Draft` },
  { value: "merged", label: msg({ context: "pull request state filter" })`Merged` },
  { value: "closed", label: msg({ context: "pull request state filter" })`Closed` },
];

const SORT_OPTIONS: ReadonlyArray<{
  readonly value: LinkedPullRequestSort;
  readonly label: string | Msg;
}> = [
  { value: "updated", label: msg("Recently updated") },
  { value: "linked", label: msg("Recently linked") },
  { value: "oldest", label: msg("Oldest updated") },
  { value: "repository", label: msg({ context: "sort option" })`Repository` },
  { value: "state", label: msg({ context: "sort option" })`State` },
];

export function ThreadPullRequestsSheet(
  _props: StaticScreenProps<{ readonly environmentId: string; readonly threadId: string }>,
) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const searchInputRef = useRef<TextInputInstance | null>(null);
  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState<LinkedPullRequestStateFilter>("all");
  const [repositoryFilter, setRepositoryFilter] = useState<string | null>(null);
  const [sort, setSort] = useState<LinkedPullRequestSort>("updated");

  const { selectedThread, selectedThreadProject, selectedEnvironmentRuntime } =
    useThreadSelection();
  const rawLinks = useLinkedPullRequests(selectedThread, selectedEnvironmentRuntime);
  const chains = useMemo(() => resolveThreadPullRequestChains(rawLinks), [rawLinks]);
  const allLinks = useMemo(() => pullRequestListLines(chains).map((line) => line.link), [chains]);
  const repositories = useMemo(() => linkedPullRequestRepositories(rawLinks), [rawLinks]);
  const lines = useMemo(
    () =>
      filterAndSortPullRequestListLines(chains, {
        query,
        state: stateFilter,
        repository: repositoryFilter,
        sort,
        openFirst: true,
      }),
    [chains, query, stateFilter, repositoryFilter, sort],
  );
  const totalCount = allLinks.length;
  const openCount = useMemo(
    () =>
      allLinks.filter((link) => link.snapshot === null || link.snapshot.state === "open").length,
    [allLinks],
  );
  const hasActiveFilter =
    query.trim().length > 0 || stateFilter !== "all" || repositoryFilter !== null;
  const hasCustomView = hasActiveFilter || sort !== "updated";
  const clearFilters = () => {
    setQuery("");
    setStateFilter("all");
    setRepositoryFilter(null);
  };
  const clearAll = () => {
    clearFilters();
    setSort("updated");
  };

  const stateOption =
    STATE_OPTIONS.find((option) => option.value === stateFilter) ?? STATE_OPTIONS[0]!;
  const sortOption = SORT_OPTIONS.find((option) => option.value === sort) ?? SORT_OPTIONS[0]!;
  const activeRepoOption = repositories.find((repo) => repo.key === repositoryFilter) ?? null;

  const stateActions = useMemo(
    () =>
      STATE_OPTIONS.map((option) => ({
        id: option.value,
        title: m(option.label),
        state: option.value === stateFilter ? ("on" as const) : ("off" as const),
      })),
    [m, stateFilter],
  );
  const repositoryActions = useMemo(
    () => [
      {
        id: "",
        title: m(msg("All repositories")),
        state: repositoryFilter === null ? ("on" as const) : ("off" as const),
      },
      ...repositories.map((repo) => ({
        id: repo.key,
        title: `${repo.label} (${repo.count})`,
        state: repo.key === repositoryFilter ? ("on" as const) : ("off" as const),
      })),
    ],
    [m, repositories, repositoryFilter],
  );
  const sortActions = useMemo(
    () =>
      SORT_OPTIONS.map((option) => ({
        id: option.value,
        title: m(option.label),
        state: option.value === sort ? ("on" as const) : ("off" as const),
      })),
    [m, sort],
  );

  const openPullRequest = useOpenPullRequest({
    replace: true,
    context: selectedThread ?? undefined,
  });
  const actions = useLinkedPullRequestActions({
    thread: selectedThread,
    project: selectedThreadProject,
    runtime: selectedEnvironmentRuntime,
  });
  const rowInputs = { lines, actions };
  const term = changeRequestTermKind(actions.terminology);
  const title = gt`${select(
    { term },
    {
      mr: "Linked merge requests",
      cr: "Linked change requests",
      other: "Linked pull requests",
    },
  )}`;

  const listHeader =
    totalCount > 0 ? (
      <View>
        <View className="flex-row px-2 pt-2 pb-2">
          <SearchField
            inputRef={searchInputRef}
            autoFocus={false}
            accessibilityLabel={gt`Search linked items`}
            clearAccessibilityLabel={gt`Clear search`}
            placeholder={gt`Search linked items`}
            value={query}
            onChangeText={setQuery}
          />
        </View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={{ marginHorizontal: -8, overflow: "visible" }}
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 6, gap: 8 }}
        >
          <ListFilterMenu
            label={m(stateOption.label)}
            active={stateFilter !== "all"}
            accessibilityLabel={gt`Filter by state`}
            actions={stateActions}
            onSelect={(next) => setStateFilter(next as LinkedPullRequestStateFilter)}
          />
          {repositories.length > 1 || repositoryFilter !== null ? (
            <ListFilterMenu
              label={
                activeRepoOption?.label ??
                repositoryFilter ??
                gt({ context: "filter menu" })`Repository`
              }
              active={repositoryFilter !== null}
              accessibilityLabel={gt`Filter by repository`}
              actions={repositoryActions}
              onSelect={(next) => setRepositoryFilter(next === "" ? null : next)}
            />
          ) : null}
          <ListFilterMenu
            label={m(sortOption.label)}
            leadingIcon="arrow.up.arrow.down"
            active={sort !== "updated"}
            accessibilityLabel={gt`Sort linked items`}
            actions={sortActions}
            onSelect={(next) => setSort(next as LinkedPullRequestSort)}
          />
        </ScrollView>
        {lines.length > 0 ? (
          <View className="flex-row items-center justify-between px-4 pt-1 pb-1">
            <Text className="text-xs text-foreground-muted">
              {hasActiveFilter
                ? gt`${{ shown: lines.length }} of ${{ total: totalCount }} shown`
                : gt`${{ open: openCount }} open · ${{ linked: totalCount }} linked`}
            </Text>
            {hasCustomView ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Reset filters and sort`}
                hitSlop={8}
                onPress={clearAll}
                className="flex-row items-center gap-1 active:opacity-70"
              >
                <SymbolView name="xmark" size={11} tintColorClassName="accent-foreground-muted" />
                <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Reset`}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    ) : null;

  const content = (
    <View className="flex-1 bg-screen">
      {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content; sheets sit outside workspace columns and keep their own header handling. */}
      <LegendList
        data={lines}
        keyExtractor={linkedPullRequestKey}
        extraData={rowInputs}
        renderItem={({ item, index }) => (
          <LinkedPullRequestRow
            line={item}
            separator={index < lines.length - 1}
            surfaceClassName="text-screen"
            openPullRequest={openPullRequest}
            actions={actions}
          />
        )}
        estimatedItemSize={88}
        recycleItems
        alwaysBounceVertical
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1 }}
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
          paddingHorizontal: 8,
        }}
        // Lifted above the rows so an iOS filter menu's dismissal morph is not covered.
        ListHeaderComponentStyle={{ zIndex: 1 }}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={
          totalCount > 0 ? (
            <View className="items-center gap-3 px-6 pt-8">
              <Text className="text-center text-sm text-foreground-muted">
                {gt`No matching linked items.`}
              </Text>
              {hasActiveFilter ? (
                <Button
                  label={gt`Clear filters`}
                  tone="secondary"
                  size="compact"
                  onPress={clearFilters}
                />
              ) : null}
            </View>
          ) : (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              {gt`${select(
                { term },
                {
                  mr: "No linked merge requests.",
                  cr: "No linked change requests.",
                  other: "No linked pull requests.",
                },
              )}`}
            </Text>
          )
        }
      />
    </View>
  );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={title}
        onClose={() => navigation.goBack()}
        actions={
          actions.canLink
            ? [
                {
                  accessibilityLabel: gt`${select(
                    { term },
                    {
                      mr: "Link merge request",
                      cr: "Link change request",
                      other: "Link pull request",
                    },
                  )}`,
                  icon: "plus",
                  onPress: actions.promptLink,
                },
              ]
            : undefined
        }
      />
      <ScreenContent>
        <T3KeyboardCommands
          enabledCommands={query.length > 0 ? ["clearSearch"] : []}
          onCommand={() => setQuery("")}
        >
          {content}
        </T3KeyboardCommands>
      </ScreenContent>
    </View>
  );
}
