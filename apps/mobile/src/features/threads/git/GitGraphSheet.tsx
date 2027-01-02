import { LegendList } from "@legendapp/list/react-native";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import {
  applyGitGraphPageResult,
  buildGitGraphRailSvg,
  gitGraphContinuationLanes,
  gitGraphLaneColor,
  gitGraphRailMetrics,
  gitGraphRefBadgeColors,
  gitGraphStatusDetail,
  layoutGitGraph,
  orderCommitRefs,
  partitionCommitRefs,
  resolveGitGraphPageView,
  summarizeCommitGraphDiffPreview,
  type GitGraphLayoutRow,
  type GitGraphPaginationState,
} from "@t3tools/client-runtime/git-graph";
import {
  formatCompactRelativeTime,
  formatRelativeTimeLabel,
} from "@t3tools/client-runtime/relative-time";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import { threadGitRepositories } from "@t3tools/client-runtime/state/thread-repositories";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ReviewCommitGraphCommit,
  ReviewCommitGraphRef,
  ReviewCommitGraphScope,
} from "@t3tools/contracts/review";
import {
  CommonActions,
  StackActions,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle, Path } from "react-native-svg";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppBar } from "../../../components/ui/AppBar";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { RefreshControl } from "../../../components/ui/RefreshControl";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { SheetPane } from "../../../components/ui/SheetPane";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";
import { filesystemEnvironment } from "../../../state/filesystem";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../../state/query";
import { reviewEnvironment } from "../../../state/review";
import { environmentSession } from "../../../state/session";
import {
  gitRepositoryRouteParams,
  gitRepositoryTargetFromRoute,
  type GitRepositoryRouteParams,
  type GitRepositoryTarget,
} from "../../../state/thread-git-target";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useSelectedThreadWorktree } from "../../../state/use-selected-thread-worktree";
import { useThreadSelection } from "../../../state/use-thread-selection";
import { vcsEnvironment } from "../../../state/vcs";
import { useEnvironmentConnection } from "../../../state/presentation";
import { InspectorSheetContext } from "../../layout/workspace-inspector-sheet";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";

const ROW_H = 54;
const MID_Y = 20;
const MAX_VISIBLE_LANES = 7;
const MAX_RAIL_W = 96;
const THREAD_FOLDER = "__thread__";
const NO_GIT_REPOSITORIES: ReadonlyArray<never> = [];

type GitGraphSheetProps = StaticScreenProps<
  {
    readonly environmentId: string;
    readonly threadId: string;
  } & GitRepositoryRouteParams
> & {
  readonly presentation?: "sheet" | "inspector";
};

function CommitRailSvg(props: {
  readonly row: GitGraphLayoutRow<ReviewCommitGraphCommit>;
  readonly maxLanes: number;
  readonly isDark: boolean;
  readonly backgroundColor: string;
}) {
  const { row, maxLanes, isDark, backgroundColor } = props;
  const rail = buildGitGraphRailSvg(row, {
    maxLanes,
    maxRailWidth: MAX_RAIL_W,
    rowHeight: ROW_H,
    midY: MID_Y,
    dashArray: "2 3",
    offWindowDashArray: "2 2.5",
  });
  const nodeColor = gitGraphLaneColor(row.colorIndex, isDark);

  return (
    <Svg width={rail.width} height={ROW_H} viewBox={`0 0 ${rail.width} ${ROW_H}`}>
      {rail.paths.map((segment) => (
        <Path
          key={segment.key}
          d={segment.d}
          stroke={gitGraphLaneColor(segment.colorIndex, isDark)}
          strokeWidth={segment.key === "ow-branch" ? 1.5 : 1.75}
          strokeLinecap="round"
          strokeDasharray={segment.dashArray}
          fill="none"
        />
      ))}
      {rail.isCurrent ? (
        <Circle
          cx={rail.nodeX}
          cy={MID_Y}
          r={6}
          stroke={nodeColor}
          strokeOpacity={0.35}
          strokeWidth={1.5}
          fill="none"
        />
      ) : null}
      <Circle
        cx={rail.nodeX}
        cy={MID_Y}
        r={3.75}
        stroke={nodeColor}
        strokeWidth={row.isMerge || rail.isUncommitted ? 2 : 1.5}
        strokeDasharray={rail.isUncommitted ? "2 1.75" : undefined}
        fill={row.isMerge || rail.isUncommitted ? backgroundColor : nodeColor}
      />
    </Svg>
  );
}

function RefPill(props: {
  readonly commitRef: ReviewCommitGraphRef;
  readonly colorIndex: number;
  readonly syncedRemotes?: ReadonlyArray<string>;
  readonly isDark: boolean;
}) {
  const palette = gitGraphRefBadgeColors(props.commitRef, props.colorIndex);
  const colors = props.isDark ? palette.dark : palette.light;
  const hasRemote = (props.syncedRemotes?.length ?? 0) > 0;
  return (
    <View
      style={{
        backgroundColor: colors.bg,
        borderColor: colors.border,
        borderWidth: 1,
        borderStyle: props.commitRef.kind === "remote" ? "dashed" : "solid",
        borderRadius: 4,
        paddingHorizontal: 5,
        paddingVertical: 1,
        maxWidth: 136,
      }}
    >
      <Text
        numberOfLines={1}
        style={{
          color: colors.fg,
          fontSize: 11,
          fontWeight: props.commitRef.isCurrent ? "600" : "500",
        }}
      >
        {hasRemote ? `${props.commitRef.name} ⇄` : props.commitRef.name}
      </Text>
    </View>
  );
}

function ContinuationRail(props: {
  readonly row: GitGraphLayoutRow<ReviewCommitGraphCommit>;
  readonly maxLanes: number;
  readonly isDark: boolean;
}) {
  const { row, maxLanes, isDark } = props;
  const { step, width } = gitGraphRailMetrics(maxLanes, MAX_RAIL_W);
  const lanes = gitGraphContinuationLanes(row);
  return (
    <View style={{ width, alignSelf: "stretch", position: "relative" }}>
      {lanes.map((lane) => (
        <View
          key={`c${lane.lane}`}
          style={{
            position: "absolute",
            left: step / 2 + lane.lane * step - 0.875,
            top: 0,
            bottom: 0,
            width: 1.75,
            backgroundColor: gitGraphLaneColor(lane.colorIndex, isDark),
            opacity: lane.dashed ? 0.55 : 1,
          }}
        />
      ))}
    </View>
  );
}

function MobileCommitDetailPanel(props: {
  readonly commit: ReviewCommitGraphCommit;
  readonly colorIndex: number;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly isDark: boolean;
  readonly onViewDiff: () => void;
}) {
  const { commit, colorIndex, environmentId, cwd, isDark, onViewDiff } = props;
  const gt = useGT();
  const m = useMessages();
  const [copied, setCopied] = useState(false);
  const preview = useEnvironmentQuery(
    reviewEnvironment.diffPreview({
      environmentId,
      input: { cwd, commitSha: commit.sha, metadataOnly: true },
    }),
  );
  const summary = summarizeCommitGraphDiffPreview(preview.data);
  const orderedRefs = orderCommitRefs(commit.refs);
  const relative = formatRelativeTimeLabel(commit.committedAt, m);
  const parents = commit.parents.map((sha) => sha.slice(0, 7)).join(", ");

  const fileCountLabel =
    summary === null
      ? null
      : summary.fileCount === 0
        ? gt`No changes`
        : summary.incomplete
          ? gt`${{ count: summary.fileCount }}+ files changed`
          : gt`${plural(
              { count: summary.fileCount },
              {
                one: part`${{ count: summary.fileCount }} file changed`,
                other: part`${{ count: summary.fileCount }} files changed`,
              },
            )}`;

  const handleCopySha = () => {
    void Clipboard.setStringAsync(commit.sha);
    setCopied(true);
  };

  return (
    <View className="gap-2 border-t border-border/40 bg-subtle/60 px-4 py-3">
      <Text className="text-[13px] font-medium text-foreground">{commit.subject}</Text>
      {orderedRefs.length > 0 ? (
        <View className="flex-row flex-wrap gap-1.5">
          {orderedRefs.map((commitRef) => (
            <RefPill
              key={`${commitRef.kind}:${commitRef.name}`}
              commitRef={commitRef}
              colorIndex={colorIndex}
              syncedRemotes={[]}
              isDark={isDark}
            />
          ))}
        </View>
      ) : null}
      <Text className="text-xs text-muted-foreground">
        {commit.author}
        {relative ? ` · ${relative}` : ""}
      </Text>
      {preview.isPending && !preview.data ? (
        <View className="flex-row items-center gap-2">
          <AppActivityIndicator size="small" />
          <Text className="text-xs text-muted-foreground">{gt`Loading…`}</Text>
        </View>
      ) : fileCountLabel !== null ? (
        <View className="flex-row items-center gap-2">
          <Text className="text-xs text-muted-foreground">{fileCountLabel}</Text>
          {summary && summary.fileCount > 0 ? (
            <View className="flex-row items-center gap-1.5">
              <Text className="font-mono text-xs font-t3-bold text-adaptive-emerald-700-300">
                +{formatDiffCount(summary.additions)}
              </Text>
              <Text className="font-mono text-xs font-t3-bold text-adaptive-rose-700-300">
                −{formatDiffCount(summary.deletions)}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
      <Text selectable className="font-mono text-[11px] text-muted-foreground">
        {commit.sha}
      </Text>
      {parents ? (
        <Text className="text-[11px] text-muted-foreground">
          {gt`Parent commits: ${{ parents }}`}
        </Text>
      ) : null}
      <View className="mt-1 flex-row items-center gap-2">
        <Button label={gt`View diff`} tone="contrast" onPress={onViewDiff} />
        <Button
          label={copied ? gt`Copied` : gt`Copy commit SHA`}
          tone="secondary"
          onPress={handleCopySha}
        />
      </View>
    </View>
  );
}

export function GitGraphSheet(props: GitGraphSheetProps) {
  const navigation = useNavigation();
  const { environmentId, threadId } = props.route.params;
  const isBlankLink = environmentId.trim().length === 0 || threadId.trim().length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when the route link names a blank environment or thread
  useEffect(() => {
    if (isBlankLink) navigation.goBack();
  }, [isBlankLink, navigation]);
  if (isBlankLink) return null;
  return (
    <GitGraphSheetContent
      key={`${environmentId}:${threadId}:${props.route.params.repositoryCwd ?? ""}`}
      {...props}
    />
  );
}

function GitGraphSheetContent(props: GitGraphSheetProps) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const presentation = props.presentation ?? "sheet";
  const isInspector = presentation === "inspector";
  const closeInspectorSheet = use(InspectorSheetContext);
  const { themeAppearance, themeVariables } = useAppearancePreferences();
  const isDark = themeAppearance === "dark";
  const backgroundColor = themeVariables["--color-card"] ?? (isDark ? "#0a0a0a" : "#ffffff");

  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const { selectedEnvironmentRuntime, selectedThreadProject } = useThreadSelection();
  const routeRepository = gitRepositoryTargetFromRoute(props.route.params);
  const threadWorktree = useSelectedThreadWorktree();
  const threadCwd = threadWorktree.selectedThreadCwd;
  const worktreePath = threadWorktree.selectedThreadWorktreePath;
  const tracksFolders = (selectedThreadProject?.trackedFolders?.length ?? 0) > 0;
  const taskFolderQuery = useEnvironmentQuery(
    tracksFolders && worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId,
          input: { worktreePath },
        })
      : null,
  );
  const projectFoldersQuery = useEnvironmentQuery(
    tracksFolders && worktreePath === null && selectedThreadProject !== null
      ? filesystemEnvironment.listFolders({
          environmentId,
          input: { projectId: selectedThreadProject.id },
        })
      : null,
  );
  const threadFolderStatus = useEnvironmentQuery(
    threadCwd !== null ? vcsEnvironment.status({ environmentId, input: { cwd: threadCwd } }) : null,
  );
  const threadFolderIsRepo = threadFolderStatus.data?.isRepo ?? true;
  const gitRepositories = threadGitRepositories({
    changed: NO_GIT_REPOSITORIES,
    taskFolder: taskFolderQuery.data?.taskFolder ?? null,
    folders: projectFoldersQuery.data?.folders ?? null,
    threadCwd,
  });
  const discoveryError =
    !threadFolderIsRepo && gitRepositories.length === 0 && routeRepository === undefined
      ? (taskFolderQuery.error ?? projectFoldersQuery.error ?? null)
      : null;
  const discoveryPending =
    !threadFolderIsRepo &&
    gitRepositories.length === 0 &&
    routeRepository === undefined &&
    (taskFolderQuery.isPending || projectFoldersQuery.isPending);
  const repoSelectionScopeKey = `${environmentId}:${threadId}:${worktreePath ?? ""}`;
  const [selectedRepoState, setSelectedRepoState] = useState<{
    readonly scopeKey: string;
    readonly cwd: string | null;
  }>(() => ({ scopeKey: repoSelectionScopeKey, cwd: routeRepository?.cwd ?? null }));
  const selectedRepoCwd =
    selectedRepoState.scopeKey === repoSelectionScopeKey
      ? selectedRepoState.cwd
      : (routeRepository?.cwd ?? null);
  const setSelectedRepoCwd = (nextCwd: string | null) =>
    setSelectedRepoState({ scopeKey: repoSelectionScopeKey, cwd: nextCwd });
  const matchedRepo =
    selectedRepoCwd === null
      ? undefined
      : gitRepositories.find((repo) => repo.cwd === selectedRepoCwd);
  const activeRepo = matchedRepo ?? (threadFolderIsRepo ? null : (gitRepositories[0] ?? null));
  const repository: GitRepositoryTarget | undefined =
    selectedRepoCwd !== null
      ? matchedRepo
        ? { key: matchedRepo.cwd, cwd: matchedRepo.cwd, name: matchedRepo.name }
        : routeRepository?.cwd === selectedRepoCwd
          ? routeRepository
          : { key: selectedRepoCwd, cwd: selectedRepoCwd, name: selectedRepoCwd }
      : activeRepo !== null
        ? { key: activeRepo.cwd, cwd: activeRepo.cwd, name: activeRepo.name }
        : undefined;
  const cwd = repository?.cwd ?? threadCwd;

  const fileAccessSession = useEnvironmentQuery(environmentSession.sessionStateAtom(environmentId));
  const fileEnvironment = useEnvironmentConnection(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    m,
  );
  const serverConfig = selectedEnvironmentRuntime?.serverConfig ?? null;
  const supported = serverConfig?.environment.capabilities.commitGraph === true;
  const [scope, setScope] = useState<ReviewCommitGraphScope>("head");
  const [loadingMoreScopeKey, setLoadingMoreScopeKey] = useState<string | null>(null);
  const [pagination, setPagination] = useState<GitGraphPaginationState | null>(null);
  const [expandedCommitSha, setExpandedCommitSha] = useState<string | null>(null);
  const paginationGenRef = useRef(0);
  const activeScopeKeyRef = useRef<string | null>(null);

  const gitStatus = useEnvironmentQuery(
    cwd !== null ? vcsEnvironment.status({ environmentId, input: { cwd } }) : null,
  );
  const statusDetail = gitGraphStatusDetail(
    branchChangesStatusRevision(gitStatus.data),
    workingTreeStatusRevision(gitStatus.data),
  );

  const graphAtom =
    supported && cwd !== null && fileAccess.canReadFiles
      ? revisionedQuery(
          reviewEnvironment.commitGraph({ environmentId, input: { cwd, scope } }),
          null,
          statusDetail === undefined ? {} : { detail: statusDetail },
        )
      : null;
  const graph = useEnvironmentQuery(graphAtom);
  const loadGraphPage = useAtomCommand(reviewEnvironment.commitGraphPage, {
    reportFailure: false,
  });

  const scopeKey = `${environmentId}:${cwd ?? ""}:${scope}`;
  const loadingMore = loadingMoreScopeKey === scopeKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate in-flight pagination RPCs on scope/repo change or unmount
  useEffect(() => {
    activeScopeKeyRef.current = scopeKey;
    return () => {
      paginationGenRef.current += 1;
      setLoadingMoreScopeKey((current) => (current === scopeKey ? null : current));
    };
  }, [scopeKey]);

  const pageView = resolveGitGraphPageView(graph.data, pagination, scopeKey);
  const layout = layoutGitGraph(pageView.commits, {
    headSha: graph.data?.headSha,
    uncommitted: graph.data?.uncommitted,
    maxVisibleLanes: MAX_VISIBLE_LANES,
  });
  const countText = graph.data
    ? `${gt`Commits`} · ${pageView.commits.length}${pageView.hasMore ? "+" : ""}`
    : null;
  const headerSubtitle = [repository?.name, countText].filter(Boolean).join(" · ") || undefined;
  const showRepoPicker = gitRepositories.length > (threadFolderIsRepo ? 0 : 1);
  const selectedRepoId = repository?.cwd ?? THREAD_FOLDER;

  const handleRefresh = () => {
    paginationGenRef.current += 1;
    setLoadingMoreScopeKey(null);
    setPagination(null);
    if (taskFolderQuery.error) taskFolderQuery.refresh();
    if (projectFoldersQuery.error) projectFoldersQuery.refresh();
    graph.refresh();
  };

  const handleLoadMore = async () => {
    if (cwd === null || loadingMore || !pageView.hasMore) return;
    const requestGen = paginationGenRef.current;
    const requestScopeKey = scopeKey;
    setLoadingMoreScopeKey(requestScopeKey);
    const baseCommits = pageView.commits;
    const expectedSnapshotToken = pageView.snapshotToken;
    const result = await loadGraphPage({
      environmentId,
      input: {
        cwd,
        scope,
        skip: baseCommits.length,
        ...(expectedSnapshotToken === undefined ? {} : { expectedSnapshotToken }),
      },
    });
    if (paginationGenRef.current !== requestGen || activeScopeKeyRef.current !== requestScopeKey) {
      return;
    }
    setLoadingMoreScopeKey((current) => (current === requestScopeKey ? null : current));
    if (result._tag === "Success") {
      setPagination(
        applyGitGraphPageResult({
          scopeKey: requestScopeKey,
          expectedSnapshotToken,
          baseCommits,
          nextPage: result.value,
        }),
      );
      return;
    }
    setPagination({
      scopeKey: requestScopeKey,
      snapshotToken: expectedSnapshotToken,
      commits: baseCommits,
      truncated: true,
      loadMoreError: formatEnvironmentQueryError(result.cause, m),
      snapshotStale: false,
    });
  };

  const navigateToReview = (
    params: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly initialSection?: "working-tree" | "branch-range";
      readonly commitSha?: string;
      readonly commitSubject?: string;
    } & GitRepositoryRouteParams,
  ) => {
    if (presentation === "sheet") {
      navigation.dispatch(StackActions.replace("ThreadReview", params));
    } else if (closeInspectorSheet) {
      closeInspectorSheet(() =>
        navigation.dispatch(CommonActions.navigate("ThreadReview", params)),
      );
    } else {
      navigation.dispatch(CommonActions.navigate("ThreadReview", params));
    }
  };

  const openWorkingTreeReview = () => {
    navigateToReview({
      environmentId,
      threadId,
      initialSection: "working-tree",
      ...gitRepositoryRouteParams(repository),
    });
  };

  const openCommitReview = (commit: ReviewCommitGraphCommit) => {
    navigateToReview({
      environmentId,
      threadId,
      commitSha: commit.sha,
      commitSubject: commit.subject,
      ...gitRepositoryRouteParams(repository),
    });
  };

  const renderBody = () => {
    if (serverConfig !== null && !supported) {
      return (
        <View className="flex-1 items-center justify-center px-6">
          <Text className="text-center text-sm text-muted-foreground">
            {gt`Update this environment's T3 Code server to view the Git graph.`}
          </Text>
        </View>
      );
    }
    if (!fileAccess.canReadFiles && !fileAccess.isPending) {
      return (
        <View className="flex-1 items-center justify-center px-6">
          <Text className="text-center text-sm text-muted-foreground">
            {fileAccess.error ?? gt`This connection cannot read host files.`}
          </Text>
        </View>
      );
    }
    if (layout.rows.length === 0) {
      if (
        fileAccess.isPending ||
        discoveryPending ||
        graph.isPending ||
        (!graph.data && !graph.error && !discoveryError)
      ) {
        return (
          <View className="flex-1 items-center justify-center gap-3 px-6">
            <AppActivityIndicator />
            <Text className="text-sm text-muted-foreground">{gt`Loading…`}</Text>
          </View>
        );
      }
      return (
        <View className="flex-1 items-center justify-center gap-3 px-6">
          <Text className="text-center text-sm text-muted-foreground">
            {discoveryError ??
              graph.error ??
              (graph.data?.isRepo ? gt`No commits yet` : gt`Not a Git repository`)}
          </Text>
          <Button label={gt`Try again`} tone="secondary" onPress={handleRefresh} />
        </View>
      );
    }

    return (
      <LegendList<GitGraphLayoutRow<ReviewCommitGraphCommit>>
        data={[...layout.rows]}
        keyExtractor={(item) => (item.kind === "commit" ? item.commit.sha : "__uncommitted__")}
        renderScrollComponent={NativeScrollView}
        recycleItems={false}
        estimatedItemSize={ROW_H}
        extraData={`${layout.maxLanes}:${isDark ? "d" : "l"}:${expandedCommitSha ?? ""}:${pageView.hasMore ? 1 : 0}:${loadingMore ? 1 : 0}:${pageView.loadMoreError ?? ""}:${pageView.snapshotStale ? 1 : 0}`}
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
        refreshControl={<RefreshControl refreshing={graph.isPending} onRefresh={handleRefresh} />}
        ListFooterComponent={
          pageView.snapshotStale ? (
            <View className="items-center gap-2 px-4 py-3">
              <Text className="text-center text-xs text-muted-foreground">
                {gt`History updated. Refresh to load older commits.`}
              </Text>
              <Button label={gt`Refresh`} tone="secondary" onPress={handleRefresh} />
            </View>
          ) : pageView.hasMore ? (
            <View className="items-center gap-2 px-4 py-3">
              {pageView.loadMoreError ? (
                <Text className="text-center text-xs text-destructive">
                  {pageView.loadMoreError}
                </Text>
              ) : null}
              <Button
                label={loadingMore ? gt`Loading…` : gt`Load more`}
                tone="secondary"
                disabled={loadingMore}
                onPress={() => void handleLoadMore()}
              />
            </View>
          ) : null
        }
        renderItem={({ item }) => {
          if (item.kind === "uncommitted") {
            const { uncommitted } = item;
            const fileLabel = uncommitted.truncated
              ? gt`${{ count: uncommitted.fileCount }}+ files changed`
              : gt`${plural(
                  { count: uncommitted.fileCount },
                  {
                    one: part`${{ count: uncommitted.fileCount }} file changed`,
                    other: part`${{ count: uncommitted.fileCount }} files changed`,
                  },
                )}`;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${gt`Uncommitted changes`}, ${fileLabel}`}
                onPress={openWorkingTreeReview}
                style={{ height: ROW_H }}
                className="flex-row items-center gap-2.5 border-b border-border/40 px-3 active:bg-subtle"
              >
                <CommitRailSvg
                  row={item}
                  maxLanes={layout.maxLanes}
                  isDark={isDark}
                  backgroundColor={backgroundColor}
                />
                <View className="min-w-0 flex-1 gap-0.5 py-1.5">
                  <Text
                    numberOfLines={1}
                    className="text-[13px] font-medium italic text-muted-foreground"
                  >
                    {gt`Uncommitted changes`}
                  </Text>
                  <Text numberOfLines={1} className="text-[11px] text-muted-foreground">
                    {fileLabel}
                  </Text>
                </View>
              </Pressable>
            );
          }

          const { commit } = item;
          const isExpanded = expandedCommitSha === commit.sha;
          const { visible: visibleRefs, overflow: overflowRefs } = partitionCommitRefs(
            commit.refs,
            2,
          );
          const compactTime = formatCompactRelativeTime(commit.committedAt, m);
          return (
            <View className="border-b border-border/40">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: isExpanded }}
                accessibilityLabel={`${commit.subject}, ${commit.sha.slice(0, 7)}`}
                onPress={() =>
                  setExpandedCommitSha((current) => (current === commit.sha ? null : commit.sha))
                }
                style={{ height: ROW_H }}
                className={`flex-row items-center gap-2.5 px-3 active:bg-subtle ${isExpanded ? "bg-subtle/60" : ""}`}
              >
                <CommitRailSvg
                  row={item}
                  maxLanes={layout.maxLanes}
                  isDark={isDark}
                  backgroundColor={backgroundColor}
                />
                <View className="min-w-0 flex-1 gap-0.5 py-1.5">
                  <View className="flex-row items-center gap-1.5">
                    <Text
                      numberOfLines={1}
                      className="min-w-0 flex-1 text-[13px] font-medium text-foreground"
                    >
                      {commit.subject}
                    </Text>
                    <Text className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {commit.sha.slice(0, 7)}
                    </Text>
                  </View>
                  <View className="flex-row items-center gap-1.5">
                    {visibleRefs.map((badge) => (
                      <RefPill
                        key={`${badge.ref.kind}:${badge.ref.name}`}
                        commitRef={badge.ref}
                        colorIndex={item.colorIndex}
                        syncedRemotes={badge.syncedRemotes}
                        isDark={isDark}
                      />
                    ))}
                    {overflowRefs.length > 0 ? (
                      <Text className="text-[11px] text-muted-foreground">
                        +{overflowRefs.length}
                      </Text>
                    ) : null}
                    <Text
                      numberOfLines={1}
                      className="min-w-0 flex-1 text-[11px] text-muted-foreground"
                    >
                      {commit.author}
                      {compactTime ? ` · ${compactTime}` : ""}
                    </Text>
                  </View>
                </View>
              </Pressable>
              {isExpanded && cwd !== null ? (
                <View className="flex-row items-stretch bg-subtle/60 pl-3">
                  <ContinuationRail row={item} maxLanes={layout.maxLanes} isDark={isDark} />
                  <View className="min-w-0 flex-1">
                    <MobileCommitDetailPanel
                      commit={commit}
                      colorIndex={item.colorIndex}
                      environmentId={environmentId}
                      cwd={cwd}
                      isDark={isDark}
                      onViewDiff={() => openCommitReview(commit)}
                    />
                  </View>
                </View>
              ) : null}
            </View>
          );
        }}
      />
    );
  };

  return (
    <SheetPane surface={isInspector ? "screen" : "sheet"}>
      <AppBar
        title={gt`Git graph`}
        subtitle={headerSubtitle}
        hideBottomBorder={!isInspector}
        onClose={isInspector ? undefined : () => navigation.goBack()}
        menus={
          showRepoPicker
            ? [
                {
                  title: gt`Repository`,
                  icon: "folder",
                  items: [
                    ...(threadFolderIsRepo
                      ? [
                          {
                            id: `repo:${THREAD_FOLDER}`,
                            title: selectedThreadProject?.title ?? gt`Workspace`,
                            selected: selectedRepoId === THREAD_FOLDER,
                            onPress: () => {
                              paginationGenRef.current += 1;
                              setLoadingMoreScopeKey(null);
                              setSelectedRepoCwd(null);
                              setPagination(null);
                              setExpandedCommitSha(null);
                            },
                          },
                        ]
                      : []),
                    ...gitRepositories.map((repo) => ({
                      id: `repo:${repo.cwd}`,
                      title: repo.name,
                      selected: selectedRepoId === repo.cwd,
                      onPress: () => {
                        paginationGenRef.current += 1;
                        setLoadingMoreScopeKey(null);
                        setSelectedRepoCwd(repo.cwd);
                        setPagination(null);
                        setExpandedCommitSha(null);
                      },
                    })),
                  ],
                },
              ]
            : undefined
        }
        refresh={{
          accessibilityLabel: gt`Refresh`,
          disabled: graph.isPending,
          onPress: handleRefresh,
        }}
      />
      <ScreenContent insetHorizontal={isInspector ? true : undefined}>
        <View className="flex-1">
          <View className="border-b border-border/60 px-4 py-2">
            <SegmentedControl<ReviewCommitGraphScope>
              size="compact"
              options={[
                {
                  value: "head",
                  label: "HEAD",
                },
                {
                  value: "all",
                  label: gt({
                    context: "git graph scope: all branches, remotes, and tags",
                  })`All`,
                },
              ]}
              selected={scope}
              onSelect={(next) => {
                paginationGenRef.current += 1;
                setLoadingMoreScopeKey(null);
                setScope(next);
                setPagination(null);
                setExpandedCommitSha(null);
              }}
            />
          </View>
          {renderBody()}
        </View>
      </ScreenContent>
    </SheetPane>
  );
}
