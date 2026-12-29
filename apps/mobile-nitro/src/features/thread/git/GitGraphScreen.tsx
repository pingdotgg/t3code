import { useAtomValue } from "@effect/atom-react";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import {
  applyGitGraphPageResult,
  gitGraphLaneColor,
  gitGraphRefBadgeColors,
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
import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  threadChangedRepositories,
  threadGitRepositories,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ReviewCommitGraphCommit,
  ReviewCommitGraphRef,
  ReviewCommitGraphScope,
} from "@t3tools/contracts/review";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import { useInspectorPane } from "../../../navigation/splitView.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { filesystemEnvironment, useFilesystemReadAccess } from "../../../state/filesystem.ts";
import { formatQueryError } from "../../../state/forge.ts";
import { useOptionalAtomValue } from "../../../state/optionalAtom.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { reviewEnvironment } from "../../../state/review.ts";
import { environmentServerConfigsAtom } from "../../../state/threadList.ts";
import { environmentThreadDetails, projectAtomOrNone } from "../../../state/threads.ts";
import { vcsEnvironment } from "../../../state/vcs.ts";
import { Button } from "../../../ui/Button.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { ScrollPage } from "../../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../../ui/SegmentedControl.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { copyText } from "../../../ui/uikit.ts";
import { ListMessage } from "../../forge/ForgeUI.tsx";
import { useThreadGit } from "./threadGit.ts";

const ROW_H = 56;
const MID_Y = 20;
const STROKE = 2;
const DEFAULT_LANE_W = 14;
const MIN_LANE_W = 10;
const MAX_VISIBLE_LANES = 7;
const MAX_RAIL_W = 92;
const THREAD_FOLDER = "__thread__";
const NO_GIT_REPOSITORIES: ReadonlyArray<never> = [];

interface GitGraphInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

function laneStep(maxLanes: number): number {
  if (maxLanes <= 0) return DEFAULT_LANE_W;
  const ideal = Math.floor(MAX_RAIL_W / maxLanes);
  return Math.max(MIN_LANE_W, Math.min(DEFAULT_LANE_W, ideal));
}

function NativeElbow(props: {
  readonly fromX: number;
  readonly toX: number;
  readonly top: number;
  readonly height: number;
  readonly color: string;
  readonly anchor: "top-to-bottom" | "bottom-to-top";
}) {
  const left = Math.min(props.fromX, props.toX) - STROKE / 2;
  const width = Math.max(STROKE, Math.abs(props.toX - props.fromX) + STROKE);
  const goesRight = props.toX > props.fromX;
  const corner = Math.min(8, Math.floor(width / 2), Math.floor(props.height / 2));
  // Clip a rounded bordered box to expose one clean curved elbow joining the two lanes.
  const inset = -(corner + STROKE + 2);
  const innerLayout =
    props.anchor === "top-to-bottom"
      ? goesRight
        ? { top: 0, right: 0, bottom: inset, left: inset }
        : { top: 0, left: 0, bottom: inset, right: inset }
      : goesRight
        ? { bottom: 0, left: 0, top: inset, right: inset }
        : { bottom: 0, right: 0, top: inset, left: inset };
  return (
    <View
      layout={{
        position: "absolute",
        left,
        top: props.top,
        width,
        height: props.height,
        overflow: "hidden",
      }}
    >
      <View
        layout={{
          position: "absolute",
          ...innerLayout,
          borderWidth: STROKE,
        }}
        style={{ borderColor: props.color, cornerRadius: corner }}
      />
    </View>
  );
}

function DashedVerticalLine(props: {
  readonly x: number;
  readonly top: number;
  readonly height: number;
  readonly color: string;
}) {
  const dashes: number[] = [];
  for (let y = props.top + 2; y + 3 <= props.top + props.height; y += 7) {
    dashes.push(y);
  }
  return (
    <>
      {dashes.map((y) => (
        <View
          key={y}
          layout={{
            position: "absolute",
            left: props.x - STROKE / 2,
            top: y,
            width: STROKE,
            height: 4,
          }}
          style={{ background: props.color, cornerRadius: 1 }}
        />
      ))}
    </>
  );
}

function CommitRail(props: {
  readonly row: GitGraphLayoutRow<ReviewCommitGraphCommit>;
  readonly maxLanes: number;
  readonly isDark: boolean;
  readonly backgroundColor: string;
}) {
  const { row, maxLanes, isDark, backgroundColor } = props;
  const step = laneStep(maxLanes);
  const width = Math.min(MAX_RAIL_W, Math.max(step, maxLanes * step));
  const laneX = (lane: number) => Math.round(step / 2 + lane * step);
  const nodeX = laneX(row.lane);
  const nodeColor = gitGraphLaneColor(row.colorIndex, isDark);
  const isUncommitted = row.kind === "uncommitted";
  const isCurrent = row.kind === "commit" && row.commit.refs.some((ref) => ref.isCurrent === true);
  const straightIncoming = row.incoming.find((edge) => edge.fromLane === row.lane);
  const straightOutgoing = row.outgoing.find((edge) => edge.toLane === row.lane);
  const sameColorStraight =
    straightIncoming !== undefined &&
    straightOutgoing !== undefined &&
    straightIncoming.colorIndex === straightOutgoing.colorIndex &&
    Boolean(straightIncoming.dashed) === Boolean(straightOutgoing.dashed);

  return (
    <View layout={{ width, height: ROW_H, flexShrink: 0 }}>
      {row.passing.map((passingLane) => {
        const color = gitGraphLaneColor(passingLane.colorIndex, isDark);
        return passingLane.dashed ? (
          <DashedVerticalLine
            key={`p${passingLane.lane}`}
            x={laneX(passingLane.lane)}
            top={0}
            height={ROW_H}
            color={color}
          />
        ) : (
          <View
            key={`p${passingLane.lane}`}
            layout={{
              position: "absolute",
              left: laneX(passingLane.lane) - STROKE / 2,
              top: 0,
              width: STROKE,
              height: ROW_H,
            }}
            style={{ background: color }}
          />
        );
      })}
      {sameColorStraight ? (
        straightIncoming.dashed ? (
          <DashedVerticalLine
            x={nodeX}
            top={0}
            height={ROW_H}
            color={gitGraphLaneColor(straightIncoming.colorIndex, isDark)}
          />
        ) : (
          <View
            layout={{
              position: "absolute",
              left: nodeX - STROKE / 2,
              top: 0,
              width: STROKE,
              height: ROW_H,
            }}
            style={{ background: gitGraphLaneColor(straightIncoming.colorIndex, isDark) }}
          />
        )
      ) : null}
      {row.incoming.map((edge) => {
        const color = gitGraphLaneColor(edge.colorIndex, isDark);
        if (edge.fromLane === row.lane) {
          if (sameColorStraight) return null;
          return edge.dashed ? (
            <DashedVerticalLine
              key={`i${edge.fromLane}`}
              x={nodeX}
              top={0}
              height={MID_Y}
              color={color}
            />
          ) : (
            <View
              key={`i${edge.fromLane}`}
              layout={{
                position: "absolute",
                left: nodeX - STROKE / 2,
                top: 0,
                width: STROKE,
                height: MID_Y,
              }}
              style={{ background: color }}
            />
          );
        }
        return (
          <NativeElbow
            key={`i${edge.fromLane}`}
            fromX={laneX(edge.fromLane)}
            toX={nodeX}
            top={0}
            height={MID_Y}
            color={color}
            anchor="bottom-to-top"
          />
        );
      })}
      {row.outgoing.map((edge) => {
        const color = gitGraphLaneColor(edge.colorIndex, isDark);
        if (edge.toLane === row.lane) {
          if (sameColorStraight) return null;
          return edge.dashed ? (
            <DashedVerticalLine
              key={`o${edge.toLane}`}
              x={nodeX}
              top={MID_Y}
              height={ROW_H - MID_Y}
              color={color}
            />
          ) : (
            <View
              key={`o${edge.toLane}`}
              layout={{
                position: "absolute",
                left: nodeX - STROKE / 2,
                top: MID_Y,
                width: STROKE,
                height: ROW_H - MID_Y,
              }}
              style={{ background: color }}
            />
          );
        }
        return (
          <NativeElbow
            key={`o${edge.toLane}`}
            fromX={nodeX}
            toX={laneX(edge.toLane)}
            top={MID_Y}
            height={ROW_H - MID_Y}
            color={color}
            anchor="top-to-bottom"
          />
        );
      })}
      {row.hasOffWindowParents ? (
        <DashedVerticalLine
          x={Math.min(width - 2, row.outgoing.length === 0 ? nodeX : nodeX + 6)}
          top={MID_Y + 6}
          height={ROW_H - MID_Y - 8}
          color={
            row.outgoing.length === 0
              ? nodeColor
              : gitGraphLaneColor(row.colorIndex <= 0 ? 1 : row.colorIndex, isDark)
          }
        />
      ) : null}
      {isCurrent ? (
        <View
          layout={{
            position: "absolute",
            left: nodeX - 6,
            top: MID_Y - 6,
            width: 12,
            height: 12,
            borderWidth: 1.5,
          }}
          style={{ borderColor: nodeColor, cornerRadius: 6, opacity: 0.35 }}
        />
      ) : null}
      <View
        layout={{
          position: "absolute",
          left: nodeX - 4,
          top: MID_Y - 4,
          width: 8,
          height: 8,
          borderWidth: row.isMerge || isUncommitted ? 2 : 1.5,
        }}
        style={{
          borderColor: nodeColor,
          background: row.isMerge || isUncommitted ? backgroundColor : nodeColor,
          cornerRadius: 4,
        }}
      />
    </View>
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
      layout={{
        paddingLeft: 5,
        paddingRight: 5,
        paddingTop: 1,
        paddingBottom: 1,
        borderWidth: 1,
        maxWidth: 136,
      }}
      style={{
        background: colors.bg,
        borderColor: colors.border,
        cornerRadius: 4,
        ...(props.commitRef.kind === "remote" ? { opacity: 0.85 } : {}),
      }}
    >
      <Text
        fontSize={11}
        fontWeight={props.commitRef.isCurrent ? "semibold" : "medium"}
        color={colors.fg}
        numberOfLines={1}
        iosRenderer="label"
      >
        {hasRemote ? `${props.commitRef.name} ⇄` : props.commitRef.name}
      </Text>
    </View>
  );
}

/** apps/mobile's GitGraphSheet: read-only commit lane graph with HEAD and All branches scopes. */
function NitroContinuationRail(props: {
  readonly row: GitGraphLayoutRow<ReviewCommitGraphCommit>;
  readonly maxLanes: number;
  readonly isDark: boolean;
}) {
  const { row, maxLanes, isDark } = props;
  const step = laneStep(maxLanes);
  const width = Math.min(MAX_RAIL_W, Math.max(step, maxLanes * step));
  const lanes = [
    ...row.passing,
    ...row.outgoing
      .filter((edge) => !row.passing.some((p) => p.lane === edge.toLane))
      .map((edge) => ({
        lane: edge.toLane,
        colorIndex: edge.colorIndex,
        ...(edge.dashed ? { dashed: true } : {}),
      })),
  ];
  return (
    <View layout={{ width, alignSelf: "stretch" }}>
      {lanes.map((lane) => (
        <View
          key={`c${lane.lane}`}
          layout={{
            position: "absolute",
            left: step / 2 + lane.lane * step - STROKE / 2,
            top: 0,
            bottom: 0,
            width: STROKE,
          }}
          style={{
            background: gitGraphLaneColor(lane.colorIndex, isDark),
            ...(lane.dashed ? { opacity: 0.55 } : {}),
          }}
        />
      ))}
    </View>
  );
}

function NitroCommitDetailPanel(props: {
  readonly commit: ReviewCommitGraphCommit;
  readonly colorIndex: number;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly isDark: boolean;
  readonly onViewDiff: () => void;
}) {
  const { commit, colorIndex, environmentId, cwd, isDark, onViewDiff } = props;
  const m = useMessages();
  const theme = useTheme();
  const [copied, setCopied] = useState(false);
  const previewResult = useOptionalAtomValue(
    reviewEnvironment.diffPreview({
      environmentId,
      input: { cwd, commitSha: commit.sha, metadataOnly: true },
    }),
  );
  const previewData =
    previewResult === null ? null : AsyncResult.getOrElse(previewResult, () => null);
  const isPreviewPending =
    previewResult === null || previewResult._tag === "Initial" || previewResult.waiting;
  const summary = summarizeCommitGraphDiffPreview(previewData);
  const orderedRefs = orderCommitRefs(commit.refs);
  const relative = formatRelativeTimeLabel(commit.committedAt, m);
  const parents = commit.parents.map((sha) => sha.slice(0, 7)).join(", ");

  const fileCountLabel =
    summary === null
      ? null
      : summary.fileCount === 0
        ? m(msg("No file changes"))
        : summary.incomplete
          ? m(msg`${{ count: summary.fileCount }}+ files changed`)
          : m(
              msg`${plural({ count: summary.fileCount }, { one: part`${{ count: summary.fileCount }} file changed`, other: part`${{ count: summary.fileCount }} files changed` })}`,
            );

  const handleCopySha = () => {
    copyText(commit.sha);
    setCopied(true);
  };

  return (
    <View
      layout={{
        gap: 6,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 12,
      }}
      style={{ background: theme.subtle }}
    >
      <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
        {commit.subject}
      </Text>
      {orderedRefs.length > 0 ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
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
      <Text fontSize={12} color={theme.secondary}>
        {`${commit.author}${relative ? ` · ${relative}` : ""}`}
      </Text>
      {isPreviewPending && previewData === null ? (
        <Text fontSize={12} color={theme.secondary}>
          {m(msg("Loading changes…"))}
        </Text>
      ) : fileCountLabel !== null ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text fontSize={12} color={theme.secondary}>
            {fileCountLabel}
          </Text>
          {summary && summary.fileCount > 0 ? (
            <>
              <Text fontSize={12} fontWeight="semibold" color={theme.online}>
                {`+${formatDiffCount(summary.additions)}`}
              </Text>
              <Text fontSize={12} fontWeight="semibold" color={theme.danger}>
                {`−${formatDiffCount(summary.deletions)}`}
              </Text>
            </>
          ) : null}
        </View>
      ) : null}
      <Text fontSize={11} color={theme.secondary}>
        {commit.sha}
      </Text>
      {parents ? (
        <Text fontSize={11} color={theme.secondary}>
          {m(msg`Parent commits: ${{ parents }}`)}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 4 }}>
        <Button label={m(msg("View diff"))} tone="primary" compact onPress={onViewDiff} />
        <Button
          label={copied ? m(msg("Copied SHA")) : m(msg("Copy commit SHA"))}
          tone="secondary"
          compact
          onPress={handleCopySha}
        />
      </View>
    </View>
  );
}

export function GitGraphScreen(props?: { readonly inspector?: GitGraphInspectorProps }) {
  const theme = useTheme();
  const isDark = theme.appearance === "dark";
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["GitGraph"];
  const inspectorPane = useInspectorPane();
  const inspector = props?.inspector;
  const environmentId = inspector?.environmentId ?? routeParams.environmentId;
  const threadId = inspector?.threadId ?? routeParams.threadId;
  const [threadRef] = useState(() => ({ environmentId, threadId }));
  const git = useThreadGit(threadRef);
  const threadOutline = useAtomValue(environmentThreadDetails.threadOutlineAtom(threadRef));
  const project = useAtomValue(projectAtomOrNone(environmentId, git.shell?.projectId));
  const threadCwd = git.target?.cwd ?? null;
  const worktreePath = git.target?.worktreePath ?? null;
  const projectId = project?.id ?? null;
  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;
  const fileAccess = useFilesystemReadAccess(environmentId);
  const serverConfig = useAtomValue(environmentServerConfigsAtom, (configs) =>
    configs.get(environmentId),
  );
  const supported = serverConfig?.environment.capabilities.commitGraph === true;

  const taskFolderAtom =
    tracksFolders && worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId,
          input: { worktreePath },
        })
      : null;
  const projectFoldersAtom =
    tracksFolders && worktreePath === null && projectId !== null
      ? filesystemEnvironment.listFolders({
          environmentId,
          input: { projectId },
        })
      : null;
  const taskFolderResult = useOptionalAtomValue(taskFolderAtom);
  const projectFoldersResult = useOptionalAtomValue(projectFoldersAtom);
  const taskFolder =
    taskFolderResult != null
      ? (AsyncResult.getOrElse(taskFolderResult, () => null)?.taskFolder ?? null)
      : null;
  const projectFolders =
    projectFoldersResult != null
      ? (AsyncResult.getOrElse(projectFoldersResult, () => null)?.folders ?? null)
      : null;
  const threadFolderIsRepo = git.status?.isRepo ?? true;
  const gitRepositories = threadGitRepositories({
    changed:
      threadOutline === null
        ? NO_GIT_REPOSITORIES
        : threadChangedRepositories(threadOutline.projection),
    taskFolder,
    folders: projectFolders,
    threadCwd,
  });
  const routeRepoCwd = (inspector === undefined ? routeParams.repositoryCwd : undefined) ?? null;
  const discoveryError =
    !threadFolderIsRepo && gitRepositories.length === 0 && routeRepoCwd === null
      ? taskFolderResult != null && AsyncResult.isFailure(taskFolderResult)
        ? formatQueryError(taskFolderResult.cause, m)
        : projectFoldersResult != null && AsyncResult.isFailure(projectFoldersResult)
          ? formatQueryError(projectFoldersResult.cause, m)
          : null
      : null;
  const discoveryPending =
    !threadFolderIsRepo &&
    gitRepositories.length === 0 &&
    routeRepoCwd === null &&
    ((taskFolderResult != null && AsyncResult.isWaiting(taskFolderResult)) ||
      (projectFoldersResult != null && AsyncResult.isWaiting(projectFoldersResult)));
  const repoSelectionScopeKey = `${environmentId}:${threadId}:${worktreePath ?? ""}`;
  const [selectedRepoState, setSelectedRepoState] = useState<{
    readonly scopeKey: string;
    readonly cwd: string | null;
  }>(() => ({ scopeKey: repoSelectionScopeKey, cwd: routeRepoCwd }));
  const selectedRepoCwd =
    selectedRepoState.scopeKey === repoSelectionScopeKey ? selectedRepoState.cwd : routeRepoCwd;
  const setSelectedRepoCwd = (nextCwd: string | null) =>
    setSelectedRepoState({ scopeKey: repoSelectionScopeKey, cwd: nextCwd });
  const matchedRepo =
    selectedRepoCwd === null
      ? undefined
      : gitRepositories.find((repo) => repo.cwd === selectedRepoCwd);
  const activeRepo = matchedRepo ?? (threadFolderIsRepo ? null : (gitRepositories[0] ?? null));
  const cwd = selectedRepoCwd ?? activeRepo?.cwd ?? threadCwd;
  const activeRepoLabel =
    matchedRepo?.name ??
    (selectedRepoCwd !== null && selectedRepoCwd === routeParams.repositoryCwd
      ? routeParams.repositoryName
      : undefined) ??
    activeRepo?.name ??
    null;

  const [scope, setScope] = useState<ReviewCommitGraphScope>("head");
  const [loadingMoreScopeKey, setLoadingMoreScopeKey] = useState<string | null>(null);
  const [pagination, setPagination] = useState<GitGraphPaginationState | null>(null);
  const [expandedCommitSha, setExpandedCommitSha] = useState<string | null>(null);
  const paginationGenRef = useRef(0);
  const activeScopeKeyRef = useRef<string | null>(null);

  const selectedCwdStatusResult = useOptionalAtomValue(
    cwd !== null && cwd !== threadCwd
      ? vcsEnvironment.status({ environmentId, input: { cwd } })
      : null,
  );
  const activeStatus =
    cwd === threadCwd
      ? git.status
      : selectedCwdStatusResult != null
        ? AsyncResult.getOrElse(selectedCwdStatusResult, () => null)
        : null;
  const branchRevision = branchChangesStatusRevision(activeStatus);
  const workingTreeRevision = workingTreeStatusRevision(activeStatus);
  const statusDetail =
    branchRevision === undefined && workingTreeRevision === undefined
      ? undefined
      : `${branchRevision ?? ""}|${workingTreeRevision ?? ""}`;

  const graphAtom =
    supported && cwd !== null && fileAccess.canReadFiles
      ? revisionedQuery(
          reviewEnvironment.commitGraph({ environmentId, input: { cwd, scope } }),
          null,
          statusDetail === undefined ? {} : { detail: statusDetail },
        )
      : null;
  const graphResult = useOptionalAtomValue(graphAtom);
  const data = graphResult != null ? AsyncResult.getOrElse(graphResult, () => null) : null;
  const isPending = graphResult != null && AsyncResult.isWaiting(graphResult);
  const error =
    graphResult != null && AsyncResult.isFailure(graphResult)
      ? formatQueryError(graphResult.cause, m)
      : null;

  const refresh = () => {
    paginationGenRef.current += 1;
    setLoadingMoreScopeKey(null);
    setPagination(null);
    if (
      taskFolderAtom !== null &&
      taskFolderResult != null &&
      AsyncResult.isFailure(taskFolderResult)
    ) {
      appAtomRegistry.refresh(taskFolderAtom);
    }
    if (
      projectFoldersAtom !== null &&
      projectFoldersResult != null &&
      AsyncResult.isFailure(projectFoldersResult)
    ) {
      appAtomRegistry.refresh(projectFoldersAtom);
    }
    if (graphAtom !== null) appAtomRegistry.refresh(graphAtom);
  };

  const scopeKey = `${environmentId}:${cwd ?? ""}:${scope}`;
  const loadingMore = loadingMoreScopeKey === scopeKey;

  useEffect(() => {
    activeScopeKeyRef.current = scopeKey;
    return () => {
      paginationGenRef.current += 1;
      setLoadingMoreScopeKey((current) => (current === scopeKey ? null : current));
    };
  }, [scopeKey]);

  const pageView = resolveGitGraphPageView(data, pagination, scopeKey);
  const layout = layoutGitGraph(pageView.commits, {
    headSha: data?.headSha,
    uncommitted: data?.uncommitted,
    maxVisibleLanes: MAX_VISIBLE_LANES,
  });
  const countText =
    data !== null
      ? `${m(msg("Commits"))} · ${pageView.commits.length}${pageView.hasMore ? "+" : ""}`
      : null;
  const subtitle = [activeRepoLabel, countText].filter(Boolean).join(" · ") || undefined;

  const handleLoadMore = async () => {
    if (cwd === null || loadingMore || !pageView.hasMore) return;
    const requestGen = paginationGenRef.current;
    const requestScopeKey = scopeKey;
    setLoadingMoreScopeKey(requestScopeKey);
    const baseCommits = pageView.commits;
    const expectedSnapshotToken = pageView.snapshotToken;
    const result = await runAtomCommand(
      appAtomRegistry,
      reviewEnvironment.commitGraphPage,
      {
        environmentId,
        input: {
          cwd,
          scope,
          skip: baseCommits.length,
          ...(expectedSnapshotToken === undefined ? {} : { expectedSnapshotToken }),
        },
      },
      { label: reviewEnvironment.commitGraphPage.label, reportFailure: false },
    );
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
      loadMoreError: formatQueryError(result.cause, m),
      snapshotStale: false,
    });
  };

  const navigateToReview = (params: DetailRoutes["ThreadReview"]) => {
    const present = () => navigation.push("ThreadReview", params);
    if (inspectorPane?.presentedInSheet) inspectorPane.closeAndRun(present);
    else if (inspector !== undefined) present();
    else navigation.replace("ThreadReview", params);
  };

  const openWorkingTreeReview = () => {
    navigateToReview({
      ...threadRef,
      initialSection: "working-tree",
      ...(cwd === null ? {} : { cwd }),
    });
  };

  const openCommitReview = (commit: ReviewCommitGraphCommit) => {
    navigateToReview({
      ...threadRef,
      commitSha: commit.sha,
      commitSubject: commit.subject,
      ...(cwd === null ? {} : { cwd }),
    });
  };

  const renderContent = () => {
    if (serverConfig !== undefined && !supported) {
      return (
        <ListMessage
          icon="arrow.triangle.2.circlepath"
          title={m(msg("Update required"))}
          detail={m(msg("Update this environment's T3 Code server to view the Git graph."))}
        />
      );
    }
    if (!fileAccess.canReadFiles && !fileAccess.isPending) {
      return (
        <ListMessage
          icon="lock"
          title={m(msg("Unavailable"))}
          detail={fileAccess.error ?? m(msg("This connection cannot read host files."))}
        />
      );
    }
    if (layout.rows.length === 0) {
      if (
        fileAccess.isPending ||
        discoveryPending ||
        isPending ||
        (data === null && error === null && discoveryError === null)
      ) {
        return (
          <ListMessage
            icon="point.topleft.down.curvedto.point.bottomright.up"
            title={m(msg("Loading commits…"))}
          />
        );
      }
      return (
        <ListMessage
          icon="point.topleft.down.curvedto.point.bottomright.up"
          title={
            discoveryError ??
            error ??
            (data?.isRepo ? m(msg("No commits yet")) : m(msg("Not a Git repository")))
          }
          actionLabel={m(msg("Try again"))}
          onAction={refresh}
        />
      );
    }

    // Fragment children let ScrollPage split each row into its own virtualized native list cell.
    return (
      <>
        {layout.rows.map((row) => {
          if (row.kind === "uncommitted") {
            const { uncommitted } = row;
            const fileLabel = uncommitted.truncated
              ? m(msg`${{ count: uncommitted.fileCount }}+ files changed`)
              : m(
                  msg`${plural({ count: uncommitted.fileCount }, { one: part`${{ count: uncommitted.fileCount }} file changed`, other: part`${{ count: uncommitted.fileCount }} files changed` })}`,
                );
            return (
              <View key="__uncommitted__">
                <Pressable
                  onPress={openWorkingTreeReview}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    height: ROW_H,
                    paddingLeft: 12,
                    paddingRight: 14,
                  }}
                >
                  <CommitRail
                    row={row}
                    maxLanes={layout.maxLanes}
                    isDark={isDark}
                    backgroundColor={theme.screen}
                  />
                  <View layout={{ flex: 1, gap: 2 }}>
                    <Text
                      fontSize={13}
                      fontWeight="medium"
                      color={theme.secondary}
                      numberOfLines={1}
                    >
                      {m(msg("Uncommitted changes"))}
                    </Text>
                    <Text fontSize={11} color={theme.secondary} numberOfLines={1}>
                      {fileLabel}
                    </Text>
                  </View>
                </Pressable>
                <View layout={{ height: 0.5 }} style={{ background: theme.separator }} />
              </View>
            );
          }

          const { commit } = row;
          const isExpanded = expandedCommitSha === commit.sha;
          const { visible: visibleRefs, overflow: overflowRefs } = partitionCommitRefs(
            commit.refs,
            2,
          );
          const compactTime = formatCompactRelativeTime(commit.committedAt, m);
          return (
            <View key={commit.sha}>
              <Pressable
                onPress={() =>
                  setExpandedCommitSha((current) => (current === commit.sha ? null : commit.sha))
                }
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  height: ROW_H,
                  paddingLeft: 12,
                  paddingRight: 14,
                }}
                style={isExpanded ? { background: theme.subtle } : undefined}
              >
                <CommitRail
                  row={row}
                  maxLanes={layout.maxLanes}
                  isDark={isDark}
                  backgroundColor={theme.screen}
                />
                <View layout={{ flex: 1, gap: 2 }}>
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Text
                      fontSize={13}
                      fontWeight="medium"
                      color={theme.foreground}
                      numberOfLines={1}
                      layout={{ flex: 1 }}
                    >
                      {commit.subject}
                    </Text>
                    <Text fontSize={11} color={theme.secondary} numberOfLines={1}>
                      {commit.sha.slice(0, 7)}
                    </Text>
                  </View>
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    {visibleRefs.map((badge) => (
                      <RefPill
                        key={`${badge.ref.kind}:${badge.ref.name}`}
                        commitRef={badge.ref}
                        colorIndex={row.colorIndex}
                        syncedRemotes={badge.syncedRemotes}
                        isDark={isDark}
                      />
                    ))}
                    {overflowRefs.length > 0 ? (
                      <Text fontSize={11} color={theme.secondary}>
                        {`+${overflowRefs.length}`}
                      </Text>
                    ) : null}
                    <Text
                      fontSize={11}
                      color={theme.secondary}
                      numberOfLines={1}
                      layout={{ flex: 1 }}
                    >
                      {`${commit.author}${compactTime ? ` · ${compactTime}` : ""}`}
                    </Text>
                  </View>
                </View>
              </Pressable>
              {isExpanded && cwd !== null ? (
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "stretch",
                    paddingLeft: 12,
                  }}
                  style={{ background: theme.subtle }}
                >
                  <NitroContinuationRail row={row} maxLanes={layout.maxLanes} isDark={isDark} />
                  <View layout={{ flex: 1 }}>
                    <NitroCommitDetailPanel
                      commit={commit}
                      colorIndex={row.colorIndex}
                      environmentId={environmentId}
                      cwd={cwd}
                      isDark={isDark}
                      onViewDiff={() => openCommitReview(commit)}
                    />
                  </View>
                </View>
              ) : null}
              <View layout={{ height: 0.5 }} style={{ background: theme.separator }} />
            </View>
          );
        })}
        {pageView.snapshotStale ? (
          <View
            key="__stale__"
            layout={{
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              paddingTop: 12,
              paddingBottom: 16,
              paddingLeft: 16,
              paddingRight: 16,
            }}
          >
            <Text fontSize={12} color={theme.secondary}>
              {m(msg("History updated. Refresh to load older commits."))}
            </Text>
            <Pressable
              onPress={refresh}
              layout={{
                paddingLeft: 14,
                paddingRight: 14,
                paddingTop: 8,
                paddingBottom: 8,
                borderWidth: 1,
              }}
              style={{ borderColor: theme.separator, cornerRadius: 8 }}
            >
              <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
                {m(msg("Refresh"))}
              </Text>
            </Pressable>
          </View>
        ) : pageView.hasMore ? (
          <View
            key="__load_more__"
            layout={{
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              paddingTop: 12,
              paddingBottom: 16,
              paddingLeft: 16,
              paddingRight: 16,
            }}
          >
            {pageView.loadMoreError ? (
              <Text fontSize={12} color={theme.danger}>
                {pageView.loadMoreError}
              </Text>
            ) : null}
            <Pressable
              disabled={loadingMore}
              onPress={() => void handleLoadMore()}
              layout={{
                paddingLeft: 14,
                paddingRight: 14,
                paddingTop: 8,
                paddingBottom: 8,
                borderWidth: 1,
              }}
              style={{
                borderColor: theme.separator,
                cornerRadius: 8,
              }}
            >
              <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
                {loadingMore ? m(msg("Loading more…")) : m(msg("Load more commits"))}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </>
    );
  };

  const showRepoPicker = gitRepositories.length > (threadFolderIsRepo ? 0 : 1);
  const selectedRepoId = activeRepo?.cwd ?? selectedRepoCwd ?? THREAD_FOLDER;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg("Git graph")),
          ...(subtitle === undefined ? {} : { subtitle }),
        }}
        actions={{
          items: [
            {
              id: "refresh-git-graph",
              title: m(msg("Refresh")),
              systemImage: "arrow.clockwise",
            },
          ],
          onSelect: refresh,
        }}
        {...(showRepoPicker
          ? {
              filters: {
                items: [
                  ...(threadFolderIsRepo
                    ? [
                        {
                          id: THREAD_FOLDER,
                          title: project?.title ?? m(msg("Workspace")),
                          group: m(msg("Repository")),
                          on: selectedRepoId === THREAD_FOLDER,
                        },
                      ]
                    : []),
                  ...gitRepositories.map((repo) => ({
                    id: repo.cwd,
                    title: repo.name,
                    group: m(msg("Repository")),
                    on: selectedRepoId === repo.cwd,
                  })),
                ],
                onSelect: (id: string) => {
                  paginationGenRef.current += 1;
                  setLoadingMoreScopeKey(null);
                  setSelectedRepoCwd(id === THREAD_FOLDER ? null : id);
                  setPagination(null);
                  setExpandedCommitSha(null);
                },
              },
            }
          : {})}
      />
      <View
        layout={{
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 8,
          paddingBottom: 8,
        }}
      >
        <SegmentedControl<ReviewCommitGraphScope>
          compact
          options={[
            {
              value: "head",
              label: m(msg({ context: "git graph scope: commits reachable from HEAD" })`HEAD`),
            },
            {
              value: "all",
              label: m(msg({ context: "git graph scope: all branches, remotes, and tags" })`All`),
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
      <View layout={{ height: 0.5 }} style={{ background: theme.separator }} />
      <ScrollPage lazy refreshControl={{ refreshing: isPending, onRefresh: refresh }}>
        {renderContent()}
      </ScrollPage>
    </View>
  );
}
