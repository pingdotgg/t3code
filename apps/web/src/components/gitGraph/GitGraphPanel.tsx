import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  GIT_GRAPH_LANE_COLORS,
  GIT_GRAPH_UNCOMMITTED_COLOR,
  applyGitGraphPageResult,
  gitGraphRefBadgeColors,
  layoutGitGraph,
  orderCommitRefs,
  partitionCommitRefs,
  resolveGitGraphPageView,
  summarizeCommitGraphDiffPreview,
  type GitGraphLayoutRow,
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
import {
  threadChangedRepositories,
  threadGitRepositories,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ReviewCommitGraphCommit,
  ReviewCommitGraphRef,
  ReviewCommitGraphUncommitted,
} from "@t3tools/contracts/review";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  CopyIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  GlobeIcon,
  TagIcon,
} from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useEffect, useRef, useState } from "react";

import type { DraftId } from "~/composerDraftStore";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useDiffPanelStore } from "~/diffPanelStore";
import { useNowMinute } from "~/hooks/useNowMinute";
import { commitCopyTarget, copyActiveReference } from "~/lib/copyThreadReference";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  useProject,
  useQuietThreadProjection,
  useQuietThreadShell,
  useServerConfigs,
} from "~/state/entities";
import { filesystemEnvironment, useFilesystemReadAccess } from "~/state/filesystem";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { DiffStatLabel } from "../chat/DiffStatLabel";
import { Button, InlineButton } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger, useSharedTooltip, withSharedTooltip } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { selectGitGraphThreadState, useGitGraphStore } from "./gitGraphStore";

const ROW_H = 30;
const MID_Y = ROW_H / 2;
const DEFAULT_LANE_W = 14;
const MIN_LANE_W = 10;
const MAX_VISIBLE_LANES = 10;
const MAX_RAIL_W = 128;
const THREAD_FOLDER = "__thread__";
const NO_GIT_REPOSITORIES: ReadonlyArray<never> = [];

const LANE_COLORS = GIT_GRAPH_LANE_COLORS.map(
  (entry) => `light-dark(${entry.light}, ${entry.dark})`,
);
const UNCOMMITTED_STROKE = `light-dark(${GIT_GRAPH_UNCOMMITTED_COLOR.light}, ${GIT_GRAPH_UNCOMMITTED_COLOR.dark})`;

const laneColor = (colorIndex: number) =>
  colorIndex < 0 ? UNCOMMITTED_STROKE : LANE_COLORS[colorIndex % LANE_COLORS.length]!;

function laneStep(maxLanes: number): number {
  if (maxLanes <= 0) return DEFAULT_LANE_W;
  const ideal = Math.floor(MAX_RAIL_W / maxLanes);
  return Math.max(MIN_LANE_W, Math.min(DEFAULT_LANE_W, ideal));
}

function refBadgeStyle(ref: ReviewCommitGraphRef, colorIndex: number) {
  const palette = gitGraphRefBadgeColors(ref, colorIndex);
  return {
    color: `light-dark(${palette.light.fg}, ${palette.dark.fg})`,
    backgroundColor: `light-dark(${palette.light.bg}, ${palette.dark.bg})`,
    borderColor: `light-dark(${palette.light.border}, ${palette.dark.border})`,
  };
}

function RefBadgeIcon({ kind }: { kind: ReviewCommitGraphRef["kind"] }) {
  switch (kind) {
    case "head":
      return <GitCommitHorizontalIcon aria-hidden="true" className="size-2.5 shrink-0" />;
    case "branch":
      return <GitBranchIcon aria-hidden="true" className="size-2.5 shrink-0" />;
    case "remote":
      return <GlobeIcon aria-hidden="true" className="size-2.5 shrink-0" />;
    case "tag":
      return <TagIcon aria-hidden="true" className="size-2.5 shrink-0" />;
  }
}

function CommitRefBadge({
  commitRef,
  colorIndex,
  syncedRemotes = [],
  compact = false,
}: {
  commitRef: ReviewCommitGraphRef;
  colorIndex: number;
  syncedRemotes?: ReadonlyArray<string>;
  compact?: boolean;
}) {
  const borderStyle = commitRef.kind === "remote" ? "border-dashed" : "";
  return (
    <span
      dir="ltr"
      style={refBadgeStyle(commitRef, colorIndex)}
      className={
        compact
          ? `inline-flex min-w-0 max-w-36 items-center gap-1 rounded-sm border px-1 py-px font-mono text-2xs leading-tight ${borderStyle}`
          : `inline-flex min-w-0 max-w-full items-center gap-1 rounded-sm border px-1.5 py-0.5 font-mono text-2xs leading-tight ${borderStyle}`
      }
    >
      <RefBadgeIcon kind={commitRef.kind} />
      {syncedRemotes.length > 0 ? (
        <GlobeIcon aria-hidden="true" className="size-2.5 shrink-0" />
      ) : null}
      <span className={commitRef.isCurrent ? "truncate font-semibold" : "truncate"}>
        {commitRef.name}
      </span>
    </span>
  );
}

function CommitGraphRail({
  row,
  maxLanes,
}: {
  row: GitGraphLayoutRow<ReviewCommitGraphCommit>;
  maxLanes: number;
}) {
  const step = laneStep(maxLanes);
  const width = Math.min(MAX_RAIL_W, Math.max(step, maxLanes * step));
  const laneX = (lane: number) => step / 2 + lane * step;
  const nodeX = laneX(row.lane);
  const nodeColor = laneColor(row.colorIndex);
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
    <svg
      width={width}
      height={ROW_H}
      viewBox={`0 0 ${width} ${ROW_H}`}
      fill="none"
      strokeWidth={1.5}
      strokeLinecap="round"
      aria-hidden="true"
      className="shrink-0"
    >
      {row.passing.map((passingLane) => (
        <path
          key={`p${passingLane.lane}`}
          d={`M${laneX(passingLane.lane)} 0V${ROW_H}`}
          stroke={laneColor(passingLane.colorIndex)}
          strokeDasharray={passingLane.dashed ? "2 2.5" : undefined}
        />
      ))}
      {sameColorStraight ? (
        <path
          d={`M${nodeX} 0V${ROW_H}`}
          stroke={laneColor(straightIncoming.colorIndex)}
          strokeDasharray={straightIncoming.dashed ? "2 2.5" : undefined}
        />
      ) : null}
      {row.incoming.map((edge) => {
        if (edge.fromLane === row.lane) {
          if (sameColorStraight) return null;
          return (
            <path
              key={`i${edge.fromLane}`}
              d={`M${nodeX} 0V${MID_Y}`}
              stroke={laneColor(edge.colorIndex)}
              strokeDasharray={edge.dashed ? "2 2.5" : undefined}
            />
          );
        }
        const fromX = laneX(edge.fromLane);
        return (
          <path
            key={`i${edge.fromLane}`}
            d={`M${fromX} 0 C${fromX} ${MID_Y * 0.65} ${nodeX} ${MID_Y * 0.35} ${nodeX} ${MID_Y}`}
            stroke={laneColor(edge.colorIndex)}
            strokeDasharray={edge.dashed ? "2 2.5" : undefined}
          />
        );
      })}
      {row.outgoing.map((edge) => {
        if (edge.toLane === row.lane) {
          if (sameColorStraight) return null;
          return (
            <path
              key={`o${edge.toLane}`}
              d={`M${nodeX} ${MID_Y}V${ROW_H}`}
              stroke={laneColor(edge.colorIndex)}
              strokeDasharray={edge.dashed ? "2 2.5" : undefined}
            />
          );
        }
        const toX = laneX(edge.toLane);
        return (
          <path
            key={`o${edge.toLane}`}
            d={`M${nodeX} ${MID_Y} C${nodeX} ${MID_Y + (ROW_H - MID_Y) * 0.65} ${toX} ${MID_Y + (ROW_H - MID_Y) * 0.35} ${toX} ${ROW_H}`}
            stroke={laneColor(edge.colorIndex)}
            strokeDasharray={edge.dashed ? "2 2.5" : undefined}
          />
        );
      })}
      {row.hasOffWindowParents ? (
        row.outgoing.length === 0 ? (
          <path d={`M${nodeX} ${MID_Y}V${ROW_H}`} stroke={nodeColor} strokeDasharray="2 2.5" />
        ) : (
          <path
            d={`M${nodeX} ${MID_Y} C${Math.min(width - 1.5, nodeX + 4)} ${MID_Y + 6} ${Math.min(width - 1.5, nodeX + 6)} ${ROW_H - 6} ${Math.min(width - 1.5, nodeX + 7)} ${ROW_H - 2}`}
            stroke={laneColor(1 + (Math.max(0, row.colorIndex) % (LANE_COLORS.length - 1)))}
            strokeDasharray="2 2"
          />
        )
      ) : null}
      {isCurrent ? (
        <circle
          cx={nodeX}
          cy={MID_Y}
          r={5.5}
          stroke={nodeColor}
          strokeOpacity={0.35}
          strokeWidth={1.5}
        />
      ) : null}
      <circle
        cx={nodeX}
        cy={MID_Y}
        r={3.5}
        stroke={nodeColor}
        strokeWidth={row.isMerge || isUncommitted ? 1.75 : 1.5}
        strokeDasharray={isUncommitted ? "2 1.75" : undefined}
        fill={row.isMerge || isUncommitted ? "var(--background)" : nodeColor}
      />
    </svg>
  );
}

function GitGraphMessage(props: { title: string; loading?: boolean; onRetry?: () => void }) {
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-4 text-center text-sm text-muted-foreground">
      {props.loading ? <Spinner size="md" tone="muted" /> : null}
      <p role="status" className="break-words">
        {props.title}
      </p>
      {props.onRetry ? (
        <Button size="sm" variant="outline" onClick={props.onRetry}>
          <T>Try again</T>
        </Button>
      ) : null}
    </div>
  );
}

function formatUncommittedSummary(
  uncommitted: ReviewCommitGraphUncommitted,
  gt: ReturnType<typeof useGT>,
): string {
  const parts: string[] = [];
  if (uncommitted.stagedCount > 0) {
    parts.push(gt`${{ count: uncommitted.stagedCount }} staged`);
  }
  if (uncommitted.unstagedCount > 0) {
    parts.push(gt`${{ count: uncommitted.unstagedCount }} modified`);
  }
  if (uncommitted.untrackedCount > 0) {
    parts.push(gt`${{ count: uncommitted.untrackedCount }} untracked`);
  }
  return parts.join(" · ");
}

function GitGraphDiffStats({
  environmentId,
  cwd,
  commitSha,
  revision,
  revisionDetail,
}: {
  environmentId: EnvironmentId;
  cwd: string;
  commitSha?: string;
  revision?: string | null | undefined;
  revisionDetail?: string | undefined;
}) {
  const gt = useGT();
  const baseAtom = cwd
    ? reviewEnvironment.diffPreview({
        environmentId,
        input:
          commitSha !== undefined
            ? { cwd, commitSha, metadataOnly: true }
            : { cwd, sourceKind: "working-tree", metadataOnly: true },
      })
    : null;
  const queryAtom =
    baseAtom === null
      ? null
      : commitSha === undefined
        ? revisionedQuery(
            baseAtom,
            revision ?? null,
            revisionDetail === undefined ? {} : { detail: revisionDetail },
          )
        : baseAtom;
  const preview = useEnvironmentQuery(queryAtom);

  if (preview.isPending && !preview.data) {
    return (
      <p className="flex items-center gap-1.5 text-2xs text-muted-foreground">
        <Spinner size="xs" tone="muted" />
        <T>Loading changes…</T>
      </p>
    );
  }

  const summary = summarizeCommitGraphDiffPreview(preview.data);
  if (!summary) return null;

  if (summary.fileCount === 0) {
    return (
      <p className="text-2xs text-muted-foreground">
        <T>No file changes</T>
      </p>
    );
  }

  const fileCountLabel = summary.incomplete
    ? gt`${{ count: summary.fileCount }}+ files changed`
    : gt`${plural(
        { count: summary.fileCount },
        {
          one: part`${{ count: summary.fileCount }} file changed`,
          other: part`${{ count: summary.fileCount }} files changed`,
        },
      )}`;

  return (
    <div className="flex items-center gap-2 text-2xs tabular-nums text-muted-foreground">
      <span>{fileCountLabel}</span>
      <DiffStatLabel additions={summary.additions} deletions={summary.deletions} layout="inline" />
    </div>
  );
}

function GitGraphUncommittedRow({
  row,
  index,
  maxLanes,
  environmentId,
  cwd,
  workspaceMutationId,
  workingTreeRevision,
  isFocused,
  isActiveInDiff,
  onRowRef,
  onFocusIndex,
  onKeyDown,
  onOpenUncommitted,
}: {
  row: Extract<GitGraphLayoutRow<ReviewCommitGraphCommit>, { readonly kind: "uncommitted" }>;
  index: number;
  maxLanes: number;
  environmentId: EnvironmentId;
  cwd: string;
  workspaceMutationId: string | null;
  workingTreeRevision: string | undefined;
  isFocused: boolean;
  isActiveInDiff: boolean;
  onRowRef: (index: number, element: HTMLDivElement | null) => void;
  onFocusIndex: (index: number) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>, index: number) => void;
  onOpenUncommitted: () => void;
}) {
  const gt = useGT();
  const { uncommitted } = row;
  const countLabel = uncommitted.truncated
    ? gt`${{ count: uncommitted.fileCount }}+ files`
    : gt`${plural(
        { count: uncommitted.fileCount },
        {
          one: part`${{ count: uncommitted.fileCount }} file`,
          other: part`${{ count: uncommitted.fileCount }} files`,
        },
      )}`;
  const summary = formatUncommittedSummary(uncommitted, gt);

  const tooltip = useSharedTooltip({
    contentKey: `uncommitted:${cwd}:${uncommitted.fileCount}:${uncommitted.stagedCount}:${uncommitted.unstagedCount}:${uncommitted.untrackedCount}:${uncommitted.truncated ? 1 : 0}:${workingTreeRevision ?? ""}`,
    side: "left",
    sideOffset: 8,
    render: () => (
      <div className="max-w-sm space-y-1.5 wrap-anywhere">
        <p className="font-medium text-popover-foreground">
          <T>Uncommitted changes</T>
        </p>
        {summary ? <p className="text-muted-foreground">{summary}</p> : null}
        <GitGraphDiffStats
          key={`working-tree:${cwd}`}
          environmentId={environmentId}
          cwd={cwd}
          revision={workspaceMutationId}
          revisionDetail={workingTreeRevision}
        />
        <p className="text-2xs text-muted-foreground/80">
          <T>Click to inspect working tree diff</T>
        </p>
      </div>
    ),
  });

  const rowElement = (
    <div
      ref={(element) => onRowRef(index, element)}
      role="option"
      aria-selected={isFocused}
      data-git-graph-index={index}
      tabIndex={isFocused ? 0 : -1}
      onFocus={() => onFocusIndex(index)}
      onKeyDown={(event) => onKeyDown(event, index)}
      onClick={onOpenUncommitted}
      className={`group flex h-[30px] cursor-pointer items-center gap-2 px-2 text-xs outline-none hover:bg-accent/50 focus-visible:bg-accent/60 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/70 ${isActiveInDiff ? "bg-accent/35" : ""}`}
    >
      <CommitGraphRail row={row} maxLanes={maxLanes} />
      <span className="min-w-0 flex-1 truncate italic text-muted-foreground">
        <T>Uncommitted changes</T>
      </span>
      <span className="shrink-0 rounded-sm border border-dashed border-border bg-muted/50 px-1.5 py-px font-mono text-2xs tabular-nums text-muted-foreground">
        {countLabel}
      </span>
    </div>
  );

  return tooltip ? withSharedTooltip(rowElement, tooltip) : rowElement;
}

function GitGraphCommitRow({
  row,
  index,
  maxLanes,
  environmentId,
  cwd,
  nowMs,
  isFocused,
  isActiveInDiff,
  onRowRef,
  onFocusIndex,
  onKeyDown,
  onOpenCommit,
  onCopySha,
}: {
  row: Extract<GitGraphLayoutRow<ReviewCommitGraphCommit>, { readonly kind: "commit" }>;
  index: number;
  maxLanes: number;
  environmentId: EnvironmentId;
  cwd: string;
  nowMs: number;
  isFocused: boolean;
  isActiveInDiff: boolean;
  onRowRef: (index: number, element: HTMLDivElement | null) => void;
  onFocusIndex: (index: number) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>, index: number, sha: string) => void;
  onOpenCommit: (sha: string) => void;
  onCopySha: (sha: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { commit } = row;
  const shortSha = commit.sha.slice(0, 7);
  const orderedRefs = orderCommitRefs(commit.refs);
  const { visible: visibleRefs, overflow: overflowRefs } = partitionCommitRefs(orderedRefs, 2);
  const compactTime = formatCompactRelativeTime(commit.committedAt, messages, nowMs);
  const fullRelativeTime = formatRelativeTimeLabel(commit.committedAt, messages, nowMs);
  const parents = commit.parents.map((sha) => sha.slice(0, 7)).join(", ");
  const parentLabel = parents ? gt`Parent commits: ${{ parents }}` : null;
  const copyLabel = messages(msg("Copy commit SHA"));

  const tooltip = useSharedTooltip({
    contentKey: `${cwd}:${commit.sha}:${compactTime}:${row.colorIndex}`,
    side: "left",
    sideOffset: 8,
    render: () => (
      <div className="max-w-sm space-y-1.5 wrap-anywhere">
        <p className="font-medium text-popover-foreground" dir="auto">
          {commit.subject}
        </p>
        {orderedRefs.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {orderedRefs.map((commitRef) => (
              <CommitRefBadge
                key={`${commitRef.kind}:${commitRef.name}`}
                commitRef={commitRef}
                colorIndex={row.colorIndex}
              />
            ))}
          </div>
        ) : null}
        <p className="text-muted-foreground">
          {commit.author}
          {fullRelativeTime ? ` · ${fullRelativeTime}` : null}
        </p>
        <GitGraphDiffStats
          key={`${cwd}:${commit.sha}`}
          environmentId={environmentId}
          cwd={cwd}
          commitSha={commit.sha}
        />
        <p className="font-mono text-2xs text-muted-foreground" dir="ltr">
          {commit.sha}
        </p>
        {parentLabel ? <p className="text-2xs text-muted-foreground">{parentLabel}</p> : null}
        <p className="text-2xs text-muted-foreground/80">
          <T>Click to inspect diff</T>
        </p>
      </div>
    ),
  });

  const handleCopyClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onCopySha(commit.sha);
  };

  const rowElement = (
    <div
      ref={(element) => onRowRef(index, element)}
      role="option"
      aria-selected={isFocused}
      data-git-graph-index={index}
      tabIndex={isFocused ? 0 : -1}
      onFocus={() => onFocusIndex(index)}
      onKeyDown={(event) => onKeyDown(event, index, commit.sha)}
      onClick={() => onOpenCommit(commit.sha)}
      className={`group flex h-[30px] cursor-pointer items-center gap-2 px-2 text-xs outline-none hover:bg-accent/50 focus-visible:bg-accent/60 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/70 ${isActiveInDiff ? "bg-accent/35" : ""}`}
    >
      <CommitGraphRail row={row} maxLanes={maxLanes} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        {visibleRefs.map((badge) => (
          <CommitRefBadge
            key={`${badge.ref.kind}:${badge.ref.name}`}
            commitRef={badge.ref}
            colorIndex={row.colorIndex}
            syncedRemotes={badge.syncedRemotes}
            compact
          />
        ))}
        {overflowRefs.length > 0 ? (
          <span
            dir="ltr"
            className="shrink-0 rounded-sm border border-border bg-muted/60 px-1 py-px font-mono text-2xs leading-tight text-muted-foreground"
          >
            +{overflowRefs.length}
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate text-foreground" dir="auto">
          {commit.subject}
        </span>
      </span>
      {compactTime ? (
        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{compactTime}</span>
      ) : null}
      <InlineButton
        tone="muted"
        tabIndex={-1}
        aria-label={`${copyLabel}: ${shortSha}`}
        onClick={handleCopyClick}
      >
        <CopyIcon
          aria-hidden
          className="hidden size-3 group-focus-within:inline-block group-hover:inline-block pointer-coarse:inline-block"
        />
        <code dir="ltr">{shortSha}</code>
      </InlineButton>
    </div>
  );

  return tooltip ? withSharedTooltip(rowElement, tooltip) : rowElement;
}

export default function GitGraphPanel({
  threadRef,
  composerDraftTarget,
  workspaceMutationId,
  visible,
}: {
  threadRef: ScopedThreadRef;
  composerDraftTarget?: ScopedThreadRef | DraftId;
  workspaceMutationId?: string | null;
  visible: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(nowMinute);
  const threadKey = scopedThreadKey(threadRef);
  const storedState = useGitGraphStore((state) => selectGitGraphThreadState(state, threadKey));
  const { scope, pagination, focusedIndex, scrollOffset } = storedState;
  const [loadingMoreScopeKey, setLoadingMoreScopeKey] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<LegendListRef | null>(null);
  const pendingFocusIndexRef = useRef<number | null>(null);
  const paginationGenRef = useRef(0);
  const activeScopeKeyRef = useRef<string | null>(null);

  const serverThread = useQuietThreadShell(threadRef);
  const threadProjection = useQuietThreadProjection(threadRef);
  const draftThread = useComposerDraftStore((store) =>
    serverThread === null && typeof composerDraftTarget === "string"
      ? store.getDraftSession(composerDraftTarget)
      : null,
  );
  const activeEnvironmentId = draftThread?.environmentId ?? threadRef.environmentId;
  const activeProjectId = serverThread?.projectId ?? draftThread?.projectId ?? null;
  const project = useProject(
    activeProjectId !== null
      ? { environmentId: activeEnvironmentId, projectId: activeProjectId }
      : null,
  );
  const activeWorktreePath = serverThread?.worktreePath ?? draftThread?.worktreePath ?? null;
  const threadCwd = activeWorktreePath ?? project?.workspaceRoot ?? null;
  const selectedGitRepositoryPath = useDiffPanelStore(
    (state) => state.gitRepositoryPathByThreadKey[threadKey] ?? null,
  );
  const activeDiffSelection = useDiffPanelStore((state) => state.byThreadKey[threadKey] ?? null);

  const config = useServerConfigs().get(activeEnvironmentId);
  const supported = config?.environment.capabilities.commitGraph === true;
  const fileAccess = useFilesystemReadAccess(activeEnvironmentId, messages);

  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;
  const taskFolderQuery = useEnvironmentQuery(
    visible && tracksFolders && activeWorktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: activeEnvironmentId,
          input: { worktreePath: activeWorktreePath },
        })
      : null,
    messages,
  );
  const projectFoldersQuery = useEnvironmentQuery(
    visible && tracksFolders && activeWorktreePath === null && activeProjectId !== null
      ? filesystemEnvironment.listFolders({
          environmentId: activeEnvironmentId,
          input: { projectId: activeProjectId },
        })
      : null,
    messages,
  );
  const threadFolderStatus = useEnvironmentQuery(
    visible && threadCwd !== null
      ? vcsEnvironment.status({
          environmentId: activeEnvironmentId,
          input: { cwd: threadCwd },
        })
      : null,
    messages,
  );
  const threadFolderIsRepo = threadFolderStatus.data?.isRepo ?? true;
  const gitRepositories = threadGitRepositories({
    changed:
      threadProjection === null
        ? NO_GIT_REPOSITORIES
        : threadChangedRepositories(threadProjection.projection),
    taskFolder: taskFolderQuery.data?.taskFolder ?? null,
    folders: projectFoldersQuery.data?.folders ?? null,
    threadCwd,
  });
  const savedGitRepository = gitRepositories.find(
    (repository) => repository.repositoryPath === selectedGitRepositoryPath,
  );
  const gitRepositoryResolving =
    selectedGitRepositoryPath !== null &&
    savedGitRepository === undefined &&
    (taskFolderQuery.isPending || projectFoldersQuery.isPending);
  const gitRepository =
    savedGitRepository ?? (threadFolderIsRepo ? null : (gitRepositories[0] ?? null));
  const cwd = gitRepositoryResolving ? null : (gitRepository?.cwd ?? threadCwd);
  const effectiveRepositoryPath = gitRepository?.repositoryPath ?? null;

  const cwdStatusQuery = useEnvironmentQuery(
    visible && cwd !== null && cwd !== threadCwd
      ? vcsEnvironment.status({
          environmentId: activeEnvironmentId,
          input: { cwd },
        })
      : null,
    messages,
  );
  const activeGitStatus = cwd === threadCwd ? threadFolderStatus.data : cwdStatusQuery.data;
  const branchRevision = branchChangesStatusRevision(activeGitStatus);
  const workingTreeRevision = workingTreeStatusRevision(activeGitStatus);
  const statusDetail =
    branchRevision === undefined && workingTreeRevision === undefined
      ? undefined
      : `${branchRevision ?? ""}|${workingTreeRevision ?? ""}`;

  const graphAtom =
    visible && supported && cwd !== null && fileAccess.canReadFiles
      ? revisionedQuery(
          reviewEnvironment.commitGraph({
            environmentId: activeEnvironmentId,
            input: { cwd, scope },
          }),
          workspaceMutationId ?? null,
          statusDetail === undefined ? {} : { detail: statusDetail },
        )
      : null;
  const graph = useEnvironmentQuery(graphAtom, messages);
  const loadGraphPage = useAtomCommand(reviewEnvironment.commitGraphPage, {
    reportFailure: false,
  });
  const scopeKey = `${activeEnvironmentId}:${cwd ?? ""}:${scope}`;
  const loadingMore = loadingMoreScopeKey === scopeKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate in-flight pagination RPCs on scope/repo change or unmount so late completions cannot overwrite the per-thread store
  useEffect(() => {
    activeScopeKeyRef.current = scopeKey;
    return () => {
      paginationGenRef.current += 1;
      setLoadingMoreScopeKey((current) => (current === scopeKey ? null : current));
    };
  }, [scopeKey]);

  if (config !== undefined && !supported) {
    return (
      <GitGraphMessage
        title={gt`Update this environment's T3 Code server to view the Git graph.`}
      />
    );
  }
  if (!fileAccess.canReadFiles && !fileAccess.isPending) {
    return (
      <GitGraphMessage title={fileAccess.error ?? gt`This connection cannot read host files.`} />
    );
  }

  const data = graph.data;
  const pageView = resolveGitGraphPageView(data, pagination, scopeKey);
  const layout = layoutGitGraph(pageView.commits, {
    headSha: data?.headSha,
    uncommitted: data?.uncommitted,
    maxVisibleLanes: MAX_VISIBLE_LANES,
  });
  const clampedFocusedIndex =
    layout.rows.length === 0 ? 0 : Math.min(focusedIndex, layout.rows.length - 1);

  const handleRowRef = (index: number, element: HTMLDivElement | null) => {
    if (element !== null && pendingFocusIndexRef.current === index) {
      pendingFocusIndexRef.current = null;
      element.focus();
    }
  };

  const focusRowAt = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(layout.rows.length - 1, nextIndex));
    useGitGraphStore.getState().setFocusedIndex(threadKey, clamped);
    pendingFocusIndexRef.current = clamped;
    listRef.current?.scrollToIndex({ index: clamped, animated: false, viewOffset: ROW_H });
    const ownerWindow = panelRef.current?.ownerDocument.defaultView ?? window;
    ownerWindow.requestAnimationFrame(() => {
      if (pendingFocusIndexRef.current !== clamped) return;
      const mounted = panelRef.current?.querySelector<HTMLElement>(
        `[data-git-graph-index="${clamped}"]`,
      );
      if (mounted) {
        pendingFocusIndexRef.current = null;
        mounted.focus();
      }
    });
  };

  const openCommitInDiff = (sha: string) => {
    useDiffPanelStore.getState().selectCommit(threadRef, sha, effectiveRepositoryPath);
    useRightPanelStore.getState().open(threadRef, "diff");
  };

  const openUncommittedInDiff = () => {
    useDiffPanelStore.getState().selectGitRepository(threadRef, effectiveRepositoryPath);
    useDiffPanelStore.getState().selectGitScope(threadRef, "unstaged");
    useRightPanelStore.getState().open(threadRef, "diff");
  };

  const copyCommitSha = (sha: string) => {
    void copyActiveReference(commitCopyTarget(sha, messages), { notifySuccess: true });
  };

  const handleRefresh = () => {
    paginationGenRef.current += 1;
    setLoadingMoreScopeKey(null);
    useGitGraphStore.getState().setPagination(threadKey, null);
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
      environmentId: activeEnvironmentId,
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
      useGitGraphStore.getState().setPagination(
        threadKey,
        applyGitGraphPageResult({
          scopeKey: requestScopeKey,
          expectedSnapshotToken,
          baseCommits,
          nextPage: result.value,
        }),
      );
      return;
    }
    useGitGraphStore.getState().setPagination(threadKey, {
      scopeKey: requestScopeKey,
      snapshotToken: expectedSnapshotToken,
      commits: baseCommits,
      truncated: true,
      loadMoreError: formatEnvironmentQueryError(result.cause, messages),
      snapshotStale: false,
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number, sha?: string) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusRowAt(index + 1);
        return;
      case "ArrowUp":
        event.preventDefault();
        focusRowAt(index - 1);
        return;
      case "Home":
        event.preventDefault();
        focusRowAt(0);
        return;
      case "End":
        event.preventDefault();
        focusRowAt(layout.rows.length - 1);
        return;
      case "Enter":
      case " ":
        event.preventDefault();
        if (sha) openCommitInDiff(sha);
        else openUncommittedInDiff();
        return;
      case "c":
      case "C":
        if (sha && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.preventDefault();
          copyCommitSha(sha);
        }
        return;
    }
  };

  const showRepoPicker = gitRepositories.length > (threadFolderIsRepo ? 0 : 1);
  const selectedRepoValue = effectiveRepositoryPath ?? THREAD_FOLDER;
  const selectedRepoLabel = gitRepository?.name ?? project?.title ?? gt`Repository`;
  const refreshLabel = graph.isPending ? gt`Refreshing…` : gt`Refresh`;
  const count = pageView.commits.length;
  const activeCommitSha = activeDiffSelection?.kind === "commit" ? activeDiffSelection.sha : null;
  const activeUnstaged = activeDiffSelection?.kind === "unstaged";

  return (
    <div
      ref={panelRef}
      className="flex h-full min-h-0 flex-col"
      aria-busy={graph.isPending || loadingMore}
    >
      <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border px-2.5 text-xs text-muted-foreground">
        <div className="flex min-w-0 items-center gap-2">
          {showRepoPicker ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<Button size="xs" variant="secondary" />}
                className="min-w-0 max-w-36 shrink"
              >
                <span className="truncate">{selectedRepoLabel}</span>
                <ChevronDownIcon className="size-3 shrink-0 opacity-70" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuRadioGroup
                  value={selectedRepoValue}
                  onValueChange={(value) => {
                    const nextPath = value === THREAD_FOLDER ? null : value;
                    const diffStore = useDiffPanelStore.getState();
                    diffStore.selectGitRepository(threadRef, nextPath);
                    if (nextPath !== effectiveRepositoryPath) {
                      const rememberedBaseRef =
                        diffStore.branchBaseRefByThreadKey[threadKey] ?? null;
                      if (activeDiffSelection?.kind === "commit" || rememberedBaseRef !== null) {
                        diffStore.selectBranchBaseRef(threadRef, null);
                        if (activeDiffSelection?.kind === "unstaged") {
                          diffStore.selectGitScope(threadRef, "unstaged");
                        } else if (activeDiffSelection?.kind === "turn") {
                          diffStore.selectTurn(
                            threadRef,
                            activeDiffSelection.turnId,
                            activeDiffSelection.filePath ?? undefined,
                          );
                        } else if (activeDiffSelection?.kind === "tool-call") {
                          const { kind: _kind, ...toolTarget } = activeDiffSelection;
                          diffStore.selectToolCall(threadRef, toolTarget);
                        }
                      }
                    }
                    paginationGenRef.current += 1;
                    setLoadingMoreScopeKey(null);
                    useGitGraphStore.getState().setPagination(threadKey, null);
                  }}
                >
                  {threadFolderIsRepo ? (
                    <DropdownMenuRadioItem value={THREAD_FOLDER} closeOnClick>
                      {project?.title ?? gt`Workspace`}
                    </DropdownMenuRadioItem>
                  ) : null}
                  {gitRepositories.map((repository) => (
                    <DropdownMenuRadioItem
                      key={repository.repositoryPath}
                      value={repository.repositoryPath}
                      closeOnClick
                    >
                      {repository.name}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          <span role="status" className="min-w-0 truncate">
            {graph.error ?? (
              <>
                <T>Commits</T>
                {data ? (
                  <>
                    {" "}
                    · {count}
                    {pageView.hasMore ? "+" : null}
                  </>
                ) : null}
              </>
            )}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <ToggleGroup
            variant="segmented"
            aria-label={gt`Commit graph scope`}
            value={[scope]}
            onValueChange={(nextValues) => {
              const next = nextValues[0];
              if (next === "head" || next === "all") {
                paginationGenRef.current += 1;
                setLoadingMoreScopeKey(null);
                useGitGraphStore.getState().setScope(threadKey, next);
              }
            }}
          >
            <Toggle value="head">
              <T context="git graph scope: commits reachable from HEAD">HEAD</T>
            </Toggle>
            <Toggle value="all">
              <T context="git graph scope: all branches, remotes, and tags">All</T>
            </Toggle>
          </ToggleGroup>
          <SharedTooltipTrigger
            label={refreshLabel}
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={refreshLabel}
                disabled={graph.isPending}
                onClick={handleRefresh}
              />
            }
          >
            <RefreshIcon refreshing={graph.isPending} />
          </SharedTooltipTrigger>
        </div>
      </header>
      {layout.rows.length === 0 ? (
        gitRepositoryResolving || graph.isPending || (!data && !graph.error) ? (
          <GitGraphMessage title={gt`Loading commits…`} loading />
        ) : (
          <GitGraphMessage
            title={graph.error ?? (data?.isRepo ? gt`No commits yet` : gt`Not a Git repository`)}
            onRetry={handleRefresh}
          />
        )
      ) : (
        <div
          role="listbox"
          aria-label={gt`Git commit graph`}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <LegendList<GitGraphLayoutRow<ReviewCommitGraphCommit>>
            ref={listRef}
            data={[...layout.rows]}
            keyExtractor={(item) => (item.kind === "commit" ? item.commit.sha : "__uncommitted__")}
            recycleItems={false}
            estimatedItemSize={ROW_H}
            drawDistance={240}
            initialScrollOffset={scrollOffset}
            onScroll={(event) => {
              const offset = event.nativeEvent.contentOffset.y;
              if (Number.isFinite(offset)) {
                useGitGraphStore.getState().setScrollOffset(threadKey, offset);
              }
            }}
            extraData={`${cwd ?? ""}:${layout.maxLanes}:${nowMinute}:${clampedFocusedIndex}:${activeCommitSha ?? ""}:${activeUnstaged ? 1 : 0}:${workingTreeRevision ?? ""}:${pageView.hasMore ? 1 : 0}:${loadingMore ? 1 : 0}:${pageView.loadMoreError ?? ""}:${pageView.snapshotStale ? 1 : 0}`}
            className="min-h-0 flex-1 overflow-x-hidden overscroll-contain py-1"
            ListFooterComponent={
              pageView.snapshotStale ? (
                <div className="flex flex-col items-center gap-1.5 px-3 py-2 text-center text-2xs text-muted-foreground">
                  <p>
                    <T>History updated. Refresh to load older commits.</T>
                  </p>
                  <Button size="xs" variant="outline" onClick={handleRefresh}>
                    <T>Refresh</T>
                  </Button>
                </div>
              ) : pageView.hasMore ? (
                <div className="flex flex-col items-center gap-1.5 px-2 py-2">
                  {pageView.loadMoreError ? (
                    <p role="status" className="text-center text-2xs text-destructive">
                      {pageView.loadMoreError}
                    </p>
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                  >
                    {loadingMore ? <Spinner size="xs" tone="muted" /> : null}
                    {loadingMore ? <T>Loading more…</T> : <T>Load more commits</T>}
                  </Button>
                </div>
              ) : null
            }
            renderItem={({ item, index }) =>
              item.kind === "uncommitted" ? (
                <GitGraphUncommittedRow
                  row={item}
                  index={index}
                  maxLanes={layout.maxLanes}
                  environmentId={activeEnvironmentId}
                  cwd={cwd ?? ""}
                  workspaceMutationId={workspaceMutationId ?? null}
                  workingTreeRevision={workingTreeRevision}
                  isFocused={index === clampedFocusedIndex}
                  isActiveInDiff={activeUnstaged}
                  onRowRef={handleRowRef}
                  onFocusIndex={(idx) =>
                    useGitGraphStore.getState().setFocusedIndex(threadKey, idx)
                  }
                  onKeyDown={(event, rowIndex) => handleKeyDown(event, rowIndex)}
                  onOpenUncommitted={openUncommittedInDiff}
                />
              ) : (
                <GitGraphCommitRow
                  row={item}
                  index={index}
                  maxLanes={layout.maxLanes}
                  environmentId={activeEnvironmentId}
                  cwd={cwd ?? ""}
                  nowMs={nowMs}
                  isFocused={index === clampedFocusedIndex}
                  isActiveInDiff={activeCommitSha === item.commit.sha}
                  onRowRef={handleRowRef}
                  onFocusIndex={(idx) =>
                    useGitGraphStore.getState().setFocusedIndex(threadKey, idx)
                  }
                  onKeyDown={(event, rowIndex, sha) => handleKeyDown(event, rowIndex, sha)}
                  onOpenCommit={openCommitInDiff}
                  onCopySha={copyCommitSha}
                />
              )
            }
          />
        </div>
      )}
    </div>
  );
}
