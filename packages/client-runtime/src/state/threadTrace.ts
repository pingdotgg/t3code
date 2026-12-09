import type {
  NodeId,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadTrace,
  OrchestrationV2TraceItem,
  OrchestrationV2TraceItemAction,
  OrchestrationV2TraceNode,
  OrchestrationV2TraceProviderTurn,
  OrchestrationV2TraceRun,
  OrchestrationV2TraceSubagent,
  OrchestrationV2TraceThread,
  OrchestrationV2TraceWorkflowAgent,
  OrchestrationV2TurnItem,
  ProviderDriverKind,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  TRACE_MAX_ITEMS_PER_THREAD,
  projectThreadRecordsToTraceThread,
} from "@t3tools/shared/threadTraceProjection";
import * as DateTime from "effect/DateTime";
import { mFallback, msg, type M } from "gt-i18n";

import type { ThreadStructureTurnItem } from "./models.ts";

export const TRACE_IDLE_GAP_THRESHOLD_MS = 30 * 60 * 1000;
const TRACE_BURST_MAX_GAP_MS = 2_000;
const TRACE_BURST_MAX_ITEM_DURATION_MS = 2_500;
const TRACE_QUIET_THRESHOLD_MS = 60_000;
const TRACE_STALLED_THRESHOLD_MS = 5 * 60 * 1000;

const TRACE_GAP_VISUAL_WEIGHT = 0.045;
const TRACE_GAP_MAX_TOTAL_VISUAL_SHARE = 0.3;

const SEARCH_NO_MATCH_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "ripgrep", "ag", "ack"]);

const NON_TOOL_ACTIONS = new Set<OrchestrationV2TraceItemAction>([
  "user",
  "assistant",
  "reasoning",
]);

const TOOL_TIME_ACTIONS = new Set<OrchestrationV2TraceItemAction>([
  "read",
  "edit",
  "command",
  "search",
  "web",
  "mcp",
  "skill",
  "other",
]);

const WAITING_ITEM_ACTIONS = new Set<OrchestrationV2TraceItemAction>(["approval", "user_input"]);

export type TraceAgentLiveness =
  | "running"
  | "waiting"
  | "quiet"
  | "stalled"
  | "completed"
  | "failed"
  | "cancelled"
  | "idle";

export interface TraceTimeBreakdown {
  readonly activeWallMs: number;
  readonly totalSpanMs: number;
  readonly idleGapMs: number;
  readonly modelMs: number;
  readonly toolsMs: number;
  readonly waitingMs: number;
  readonly delegatedMs: number;
  readonly subagentWorkMs: number;
  readonly parallelismRatio: number;
}

export interface TraceAxisSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly startRatio: number;
  readonly endRatio: number;
}

export interface TraceIdleGap {
  readonly id: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly label: string;
  readonly startRatio: number;
  readonly endRatio: number;
}

export interface TraceAxisTick {
  readonly ratio: number;
  readonly timeMs: number;
  readonly elapsedActiveMs: number;
  readonly label: string;
}

export interface TraceTimeAxis {
  readonly minMs: number;
  readonly maxMs: number;
  readonly activeDurationMs: number;
  readonly segments: ReadonlyArray<TraceAxisSegment>;
  readonly gaps: ReadonlyArray<TraceIdleGap>;
  readonly ticks: ReadonlyArray<TraceAxisTick>;
  readonly mapTimeToRatio: (timeMs: number) => number;
}

export interface TraceTaskItem {
  readonly id: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly ordinal: number;
  readonly type: string;
  readonly action: OrchestrationV2TraceItemAction;
  readonly status: OrchestrationV2TraceItem["status"];
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly title: string;
  readonly isFailure: boolean;
  readonly isNoMatch: boolean;
  readonly isActive: boolean;
  readonly filePaths: ReadonlyArray<string>;
  readonly additions: number | undefined;
  readonly deletions: number | undefined;
  readonly commandProgram: string | undefined;
  readonly exitCode: number | undefined;
  readonly toolName: string | undefined;
  readonly toolSourceName: string | undefined;
  readonly skillName: string | undefined;
  readonly childThreadId: ThreadId | undefined;
}

export interface TraceLaneMark {
  readonly id: string;
  readonly primaryItemId: TurnItemId;
  readonly itemIds: ReadonlyArray<TurnItemId>;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly agentId: string;
  readonly agentTitle: string;
  readonly action: OrchestrationV2TraceItemAction;
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly startRatio: number;
  readonly endRatio: number;
  readonly count: number;
  readonly isFailure: boolean;
  readonly isNoMatch: boolean;
  readonly isActive: boolean;
  readonly title: string;
  readonly filePaths: ReadonlyArray<string>;
  readonly commandProgram: string | undefined;
  readonly exitCode: number | undefined;
  readonly toolName: string | undefined;
  readonly toolSourceName: string | undefined;
  readonly skillName: string | undefined;
  readonly childThreadId: ThreadId | undefined;
  readonly items: ReadonlyArray<TraceTaskItem>;
}

export type TraceTaskEntry =
  | {
      readonly kind: "item";
      readonly id: string;
      readonly item: TraceTaskItem;
    }
  | {
      readonly kind: "burst";
      readonly id: string;
      readonly action: OrchestrationV2TraceItemAction;
      readonly startMs: number;
      readonly endMs: number;
      readonly durationMs: number;
      readonly count: number;
      readonly title: string;
      readonly items: ReadonlyArray<TraceTaskItem>;
    }
  | {
      readonly kind: "gap";
      readonly id: string;
      readonly startMs: number;
      readonly endMs: number;
      readonly durationMs: number;
      readonly label: string;
    };

export interface TraceTokenTotals {
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly peakContextTokens: number | null;
  readonly maxContextTokens: number | null;
}

export interface TraceCounts {
  readonly reads: number;
  readonly edits: number;
  readonly commands: number;
  readonly searches: number;
  readonly web: number;
  readonly mcp: number;
  readonly skills: number;
  readonly subagents: number;
  readonly compactions: number;
  readonly approvals: number;
  readonly userInputs: number;
  readonly failures: number;
  readonly searchNoMatches: number;
  readonly totalTools: number;
  readonly totalItems: number;
}

export interface TraceActionInsight {
  readonly action: OrchestrationV2TraceItemAction;
  readonly count: number;
  readonly failures: number;
  readonly noMatches: number;
  readonly totalDurationMs: number;
}

export interface TraceCommandInsight {
  readonly program: string;
  readonly count: number;
  readonly failures: number;
  readonly noMatches: number;
  readonly totalDurationMs: number;
}

export interface TraceNamedToolInsight {
  readonly name: string;
  readonly sourceName: string | undefined;
  readonly count: number;
  readonly failures: number;
  readonly totalDurationMs: number;
}

export interface TraceFileAgentTouch {
  readonly agentId: string;
  readonly agentTitle: string;
  readonly depth: number;
  readonly reads: number;
  readonly writes: number;
}

export interface TraceFileActivity {
  readonly path: string;
  readonly reads: number;
  readonly writes: number;
  readonly totalTouches: number;
  readonly additions: number;
  readonly deletions: number;
  readonly heat: number;
  readonly agents: ReadonlyArray<TraceFileAgentTouch>;
  readonly latestRunId: RunId | null;
  readonly latestWriteItemId: TurnItemId | null;
  readonly latestWriteThreadId: ThreadId | null;
  readonly latestItemId: TurnItemId;
  readonly latestItemThreadId: ThreadId;
  readonly lastTouchedMs: number;
}

export interface TraceAgentRow {
  readonly id: string;
  readonly parentId: string | null;
  readonly kind: "root" | "subagent" | "workflow" | "workflow_agent" | "remote";
  readonly depth: number;
  readonly title: string;
  readonly model: string | null;
  readonly driver: ProviderDriverKind | null;
  readonly threadId: ThreadId | null;
  readonly subagentId: NodeId | null;
  readonly remoteLabel: string | undefined;
  readonly liveness: TraceAgentLiveness;
  readonly isActive: boolean;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly durationMs: number;
  readonly startRatio: number | null;
  readonly endRatio: number | null;
  readonly lastActivityMs: number | null;
  readonly quietDurationMs: number | null;
  readonly hasChildren: boolean;
  readonly childCount: number;
  readonly collapsed: boolean;
  readonly counts: TraceCounts;
  readonly tokens: TraceTokenTotals;
  readonly marks: ReadonlyArray<TraceLaneMark>;
  readonly taskEntries: ReadonlyArray<TraceTaskEntry>;
}

export interface TraceFailedItemEntry extends TraceTaskItem {
  readonly agentId: string;
  readonly agentTitle: string;
}

export interface ThreadTraceSummary {
  readonly rootThreadId: ThreadId;
  readonly isActive: boolean;
  readonly truncated: boolean;
  readonly hasTruncatedItems: boolean;
  readonly timeBreakdown: TraceTimeBreakdown;
  readonly axis: TraceTimeAxis;
  readonly counts: TraceCounts;
  readonly tokens: TraceTokenTotals;
  readonly agents: ReadonlyArray<TraceAgentRow>;
  readonly allAgentCount: number;
  readonly activeAgentCount: number;
  readonly failedAgentCount: number;
  readonly files: ReadonlyArray<TraceFileActivity>;
  readonly actionInsights: ReadonlyArray<TraceActionInsight>;
  readonly commandInsights: ReadonlyArray<TraceCommandInsight>;
  readonly mcpInsights: ReadonlyArray<TraceNamedToolInsight>;
  readonly skillInsights: ReadonlyArray<TraceNamedToolInsight>;
  readonly failedItems: ReadonlyArray<TraceFailedItemEntry>;
}

export interface AggregateThreadTraceOptions {
  readonly nowMs: number;
  readonly foldBursts?: boolean | undefined;
  readonly includeNonToolItems?: boolean | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly collapsedAgentIds?: ReadonlySet<string> | undefined;
  readonly actionFilter?: OrchestrationV2TraceItemAction | "failure" | null | undefined;
  readonly resolve?: M | undefined;
}

type Interval = readonly [start: number, end: number];

function toEpochMs(value: DateTime.Utc | number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (DateTime.isDateTime(value)) {
    return DateTime.toEpochMillis(value);
  }
  return null;
}

/** Grep/rg exit code 1 means "no matches found", not an error. */
export function isSearchNoMatchExit(
  item: Pick<OrchestrationV2TraceItem, "type" | "commandProgram" | "exitCode">,
): boolean {
  return (
    item.type === "command_execution" &&
    item.exitCode === 1 &&
    item.commandProgram !== undefined &&
    SEARCH_NO_MATCH_PROGRAMS.has(item.commandProgram.toLowerCase())
  );
}

export function isTraceItemFailure(
  item: Pick<
    OrchestrationV2TraceItem,
    "type" | "status" | "commandProgram" | "exitCode" | "outputIndicatesFailure"
  >,
): boolean {
  if (isSearchNoMatchExit(item)) return false;
  if (item.type === "error" || item.status === "failed") return true;
  if (item.type === "command_execution") {
    if (item.exitCode !== undefined) return item.exitCode !== 0;
    return item.outputIndicatesFailure === true;
  }
  if (item.type === "dynamic_tool") {
    return item.outputIndicatesFailure === true;
  }
  return false;
}

function isTraceItemActive(status: OrchestrationV2TraceItem["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function isToolTraceAction(action: OrchestrationV2TraceItemAction): boolean {
  return !NON_TOOL_ACTIONS.has(action);
}

export function formatCompactGap(durationMs: number): string {
  const totalMinutes = Math.max(1, Math.round(durationMs / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.round(totalMinutes / 60);
  if (totalHours < 24) return `${totalHours}h`;
  const days = Math.round(totalHours / 24);
  return `${days}d`;
}

export function formatCompactDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "0ms";
  if (durationMs < 1_000) return `${Math.max(1, Math.round(durationMs))}ms`;
  if (durationMs < 10_000) return `${(durationMs / 1_000).toFixed(1).replace(/\.0$/, "")}s`;
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function normalizeIntervals(raw: ReadonlyArray<Interval>): Interval[] {
  const valid = raw
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  if (valid.length === 0) return [];
  const merged: Interval[] = [];
  let [curStart, curEnd] = valid[0]!;
  for (let i = 1; i < valid.length; i += 1) {
    const [nextStart, nextEnd] = valid[i]!;
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      merged.push([curStart, curEnd]);
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  merged.push([curStart, curEnd]);
  return merged;
}

function bridgeIntervals(raw: ReadonlyArray<Interval>, maxGapMs: number): Interval[] {
  const merged = normalizeIntervals(raw);
  if (merged.length <= 1) return merged;
  const bridged: Interval[] = [];
  let [curStart, curEnd] = merged[0]!;
  for (let i = 1; i < merged.length; i += 1) {
    const [nextStart, nextEnd] = merged[i]!;
    if (nextStart - curEnd <= maxGapMs) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      bridged.push([curStart, curEnd]);
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  bridged.push([curStart, curEnd]);
  return bridged;
}

function intersectIntervals(a: ReadonlyArray<Interval>, b: ReadonlyArray<Interval>): Interval[] {
  const left = normalizeIntervals(a);
  const right = normalizeIntervals(b);
  const result: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const start = Math.max(left[i]![0], right[j]![0]);
    const end = Math.min(left[i]![1], right[j]![1]);
    if (end > start) result.push([start, end]);
    if (left[i]![1] < right[j]![1]) i += 1;
    else j += 1;
  }
  return result;
}

function subtractIntervals(
  base: ReadonlyArray<Interval>,
  remove: ReadonlyArray<Interval>,
): Interval[] {
  const left = normalizeIntervals(base);
  const right = normalizeIntervals(remove);
  if (right.length === 0) return left;
  const result: Interval[] = [];
  let j = 0;
  for (const [start, end] of left) {
    let cursor = start;
    while (j < right.length && right[j]![1] <= cursor) j += 1;
    let k = j;
    while (k < right.length && right[k]![0] < end) {
      const [remStart, remEnd] = right[k]!;
      if (remStart > cursor) result.push([cursor, remStart]);
      cursor = Math.max(cursor, remEnd);
      if (cursor >= end) break;
      k += 1;
    }
    if (cursor < end) result.push([cursor, end]);
  }
  return result;
}

function sumIntervalsMs(intervals: ReadonlyArray<Interval>): number {
  let total = 0;
  for (const [start, end] of intervals) {
    total += Math.max(0, end - start);
  }
  return total;
}

function normalizeTraceFilePath(rawPath: string, workspaceRoot: string | null | undefined): string {
  const slashPath = rawPath.trim().replaceAll("\\", "/").replace(/\/+/gu, "/");
  if (!slashPath) return slashPath;
  if (workspaceRoot) {
    const normalizedRoot = workspaceRoot.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
    if (normalizedRoot.length > 0) {
      const prefix = `${normalizedRoot}/`;
      if (slashPath.startsWith(prefix)) {
        return slashPath.slice(prefix.length).replace(/^\.\//u, "");
      }
      if (slashPath.toLowerCase().startsWith(prefix.toLowerCase())) {
        return slashPath.slice(prefix.length).replace(/^\.\//u, "");
      }
    }
  }
  return slashPath.replace(/^\.\//u, "");
}

function mergeById<T extends { readonly id: string }>(
  base: ReadonlyArray<T>,
  overlay: ReadonlyArray<T>,
  sort?: (left: T, right: T) => number,
): T[] {
  const map = new Map<string, T>();
  for (const entry of base) map.set(entry.id, entry);
  for (const entry of overlay) map.set(entry.id, entry);
  const values = [...map.values()];
  return sort ? values.sort(sort) : values;
}

export type LiveTraceProjectionSlice = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "nodes" | "subagents" | "providerThreads" | "providerTurns" | "runtimeRequests"
> & {
  readonly thread: Pick<
    OrchestrationV2ThreadProjection["thread"],
    | "id"
    | "title"
    | "modelSelection"
    | "providerInstanceId"
    | "activeProviderThreadId"
    | "createdAt"
  > & {
    readonly updatedAt?: DateTime.Utc | undefined;
  };
  readonly turnItems: ReadonlyArray<ThreadStructureTurnItem>;
};

function materializeStructureTurnItem(
  item: ThreadStructureTurnItem,
  fallbackNow: DateTime.Utc,
): OrchestrationV2TurnItem {
  if ((item.type === "assistant_message" || item.type === "reasoning") && !("updatedAt" in item)) {
    return {
      ...item,
      text: "",
      updatedAt: item.completedAt ?? item.startedAt ?? fallbackNow,
    };
  }
  return item as OrchestrationV2TurnItem;
}

/**
 * Overlays already-received live client projection data onto an on-demand server trace
 * (or builds a root-only trace while the server RPC is in flight), avoiding polling.
 */
export function mergeLiveProjectionIntoTrace(
  trace: OrchestrationV2ThreadTrace | null,
  liveProjection: LiveTraceProjectionSlice | null | undefined,
  nowMs: number,
): OrchestrationV2ThreadTrace | null {
  if (liveProjection == null) return trace;
  const fallbackNow = DateTime.makeUnsafe(nowMs);
  const projectedRoot = projectThreadRecordsToTraceThread({
    thread: {
      ...liveProjection.thread,
      updatedAt: liveProjection.thread.updatedAt ?? fallbackNow,
    },
    parentThreadId: null,
    parentSubagentId: null,
    depth: 0,
    runs: liveProjection.runs,
    nodes: liveProjection.nodes,
    subagents: liveProjection.subagents,
    providerThreads: liveProjection.providerThreads,
    providerTurns: liveProjection.providerTurns,
    runtimeRequests: liveProjection.runtimeRequests,
    turnItems: liveProjection.turnItems.map((item) =>
      materializeStructureTurnItem(item, fallbackNow),
    ),
    itemBudget: TRACE_MAX_ITEMS_PER_THREAD,
  });

  if (trace === null) {
    return {
      rootThreadId: projectedRoot.threadId,
      generatedAt: DateTime.makeUnsafe(nowMs),
      maxDepth: 0,
      threads: [projectedRoot],
      truncated: projectedRoot.itemsTruncated,
    };
  }

  if (trace.rootThreadId !== projectedRoot.threadId) return trace;
  const existingRoot = trace.threads.find((thread) => thread.threadId === trace.rootThreadId);
  if (existingRoot === undefined) {
    return {
      ...trace,
      threads: [projectedRoot, ...trace.threads],
    };
  }

  const rolledBackRunIds = new Set(
    liveProjection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const existingLiveItems = existingRoot.items.filter(
    (item) => item.runId === null || !rolledBackRunIds.has(item.runId),
  );
  const existingLiveRuns = existingRoot.runs.filter((run) => !rolledBackRunIds.has(run.id));
  const mergedItems = mergeById(
    existingLiveItems,
    projectedRoot.items,
    (left, right) => left.ordinal - right.ordinal,
  );
  const mergedRoot: OrchestrationV2TraceThread = {
    ...existingRoot,
    title: projectedRoot.title,
    model: projectedRoot.model,
    driver: projectedRoot.driver ?? existingRoot.driver,
    updatedAt: projectedRoot.updatedAt,
    runs: mergeById(existingLiveRuns, projectedRoot.runs, (a, b) => a.ordinal - b.ordinal),
    nodes: mergeById(existingRoot.nodes, projectedRoot.nodes),
    subagents: mergeById(existingRoot.subagents, projectedRoot.subagents),
    providerTurns: mergeById(
      existingRoot.providerTurns,
      projectedRoot.providerTurns,
      (a, b) => a.ordinal - b.ordinal,
    ),
    runtimeRequests: mergeById(existingRoot.runtimeRequests, projectedRoot.runtimeRequests),
    items: mergedItems,
    totalItemCount: Math.max(existingRoot.totalItemCount, mergedItems.length),
  };

  return {
    ...trace,
    threads: trace.threads.map((thread) =>
      thread.threadId === trace.rootThreadId ? mergedRoot : thread,
    ),
  };
}

function emptyCounts(): TraceCounts {
  return {
    reads: 0,
    edits: 0,
    commands: 0,
    searches: 0,
    web: 0,
    mcp: 0,
    skills: 0,
    subagents: 0,
    compactions: 0,
    approvals: 0,
    userInputs: 0,
    failures: 0,
    searchNoMatches: 0,
    totalTools: 0,
    totalItems: 0,
  };
}

function emptyTokens(): TraceTokenTotals {
  return {
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    peakContextTokens: null,
    maxContextTokens: null,
  };
}

function addTokens(left: TraceTokenTotals, right: TraceTokenTotals): TraceTokenTotals {
  return {
    totalTokens: left.totalTokens + right.totalTokens,
    inputTokens: left.inputTokens + right.inputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
    peakContextTokens:
      left.peakContextTokens === null
        ? right.peakContextTokens
        : right.peakContextTokens === null
          ? left.peakContextTokens
          : Math.max(left.peakContextTokens, right.peakContextTokens),
    maxContextTokens: right.maxContextTokens ?? left.maxContextTokens,
  };
}

function computeThreadTokens(
  providerTurns: ReadonlyArray<OrchestrationV2TraceProviderTurn>,
): TraceTokenTotals {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let hasTurnUsage = false;
  let peakContextTokens: number | null = null;
  let maxContextTokens: number | null = null;
  let fallbackTotal = 0;

  for (const turn of providerTurns) {
    if (turn.tokenUsage !== undefined) {
      peakContextTokens =
        peakContextTokens === null
          ? turn.tokenUsage.usedTokens
          : Math.max(peakContextTokens, turn.tokenUsage.usedTokens);
      if (turn.tokenUsage.maxTokens !== undefined && turn.tokenUsage.maxTokens !== null) {
        maxContextTokens = turn.tokenUsage.maxTokens;
      }
      fallbackTotal = Math.max(fallbackTotal, turn.tokenUsage.usedTokens);
    }
    if (turn.turnTokenUsage !== undefined && turn.turnTokenUsage.usageStatus !== "unavailable") {
      const turnIn = turn.turnTokenUsage.inputTokens ?? 0;
      const turnOut = turn.turnTokenUsage.outputTokens ?? 0;
      if (turnIn > 0 || turnOut > 0) {
        hasTurnUsage = true;
        inputTokens += turnIn;
        cachedInputTokens += turn.turnTokenUsage.cachedInputTokens ?? 0;
        outputTokens += turnOut;
        reasoningTokens += turn.turnTokenUsage.reasoningTokens ?? 0;
      }
    }
  }

  return {
    totalTokens: hasTurnUsage ? inputTokens + outputTokens : fallbackTotal,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningTokens,
    peakContextTokens,
    maxContextTokens,
  };
}

function buildTaskItem(
  item: OrchestrationV2TraceItem,
  nowMs: number,
  workspaceRoot: string | null | undefined,
): TraceTaskItem {
  const updatedMs = toEpochMs(item.updatedAt) ?? nowMs;
  const startedMs = toEpochMs(item.startedAt) ?? toEpochMs(item.completedAt) ?? updatedMs;
  const active = isTraceItemActive(item.status);
  const completedMs = toEpochMs(item.completedAt);
  const endMs = Math.max(
    startedMs,
    active ? Math.max(updatedMs, nowMs) : (completedMs ?? updatedMs),
  );
  const noMatch = isSearchNoMatchExit(item);
  const failed = isTraceItemFailure(item);
  const filePaths = (item.filePaths ?? [])
    .map((path) => normalizeTraceFilePath(path, workspaceRoot))
    .filter((path) => path.length > 0);

  return {
    id: item.id,
    threadId: item.threadId,
    runId: item.runId,
    ordinal: item.ordinal,
    type: item.type,
    action: item.action,
    status: item.status,
    startMs: startedMs,
    endMs,
    durationMs: Math.max(0, endMs - startedMs),
    title: item.title ?? item.toolName ?? item.commandProgram ?? item.type,
    isFailure: failed,
    isNoMatch: noMatch,
    isActive: active,
    filePaths,
    additions: item.additions,
    deletions: item.deletions,
    commandProgram: item.commandProgram,
    exitCode: item.exitCode,
    toolName: item.toolName,
    toolSourceName: item.toolSourceName,
    skillName: item.skillName,
    childThreadId: item.childThreadId,
  };
}

function countTaskItems(items: ReadonlyArray<TraceTaskItem>, subagentCount: number): TraceCounts {
  let reads = 0;
  let edits = 0;
  let commands = 0;
  let searches = 0;
  let web = 0;
  let mcp = 0;
  let skills = 0;
  let compactions = 0;
  let approvals = 0;
  let userInputs = 0;
  let failures = 0;
  let searchNoMatches = 0;
  let totalTools = 0;

  for (const item of items) {
    if (item.isFailure) failures += 1;
    if (item.isNoMatch) searchNoMatches += 1;
    switch (item.action) {
      case "read":
        reads += 1;
        totalTools += 1;
        break;
      case "edit":
        edits += 1;
        totalTools += 1;
        break;
      case "command":
        commands += 1;
        totalTools += 1;
        break;
      case "search":
        searches += 1;
        totalTools += 1;
        break;
      case "web":
        web += 1;
        totalTools += 1;
        break;
      case "mcp":
        mcp += 1;
        totalTools += 1;
        break;
      case "skill":
        skills += 1;
        totalTools += 1;
        break;
      case "compaction":
        compactions += 1;
        break;
      case "approval":
        approvals += 1;
        break;
      case "user_input":
        userInputs += 1;
        break;
      case "other":
        totalTools += 1;
        break;
      default:
        break;
    }
  }

  return {
    reads,
    edits,
    commands,
    searches,
    web,
    mcp,
    skills,
    subagents: subagentCount,
    compactions,
    approvals,
    userInputs,
    failures,
    searchNoMatches,
    totalTools,
    totalItems: items.length,
  };
}

function burstLabel(action: OrchestrationV2TraceItemAction, count: number): string {
  switch (action) {
    case "read":
      return `${count} reads`;
    case "edit":
      return `${count} edits`;
    case "command":
      return `${count} commands`;
    case "search":
      return `${count} searches`;
    case "web":
      return `${count} web calls`;
    case "mcp":
      return `${count} MCP calls`;
    case "skill":
      return `${count} skills`;
    case "subagent":
      return `${count} subagents`;
    case "reasoning":
      return `${count} thoughts`;
    default:
      return `${count} calls`;
  }
}

function canFoldIntoBurst(left: TraceTaskItem, right: TraceTaskItem, groupEndMs: number): boolean {
  if (left.action !== right.action) return false;
  if (left.action === "user" || left.action === "assistant" || left.action === "subagent") {
    return false;
  }
  if (left.isFailure || right.isFailure || left.isActive || right.isActive) return false;
  if (left.isNoMatch !== right.isNoMatch) return false;
  if (
    left.durationMs > TRACE_BURST_MAX_ITEM_DURATION_MS ||
    right.durationMs > TRACE_BURST_MAX_ITEM_DURATION_MS
  ) {
    return false;
  }
  return right.startMs - groupEndMs <= TRACE_BURST_MAX_GAP_MS;
}

function buildTaskEntriesAndMarks(input: {
  readonly agentId: string;
  readonly agentTitle: string;
  readonly items: ReadonlyArray<TraceTaskItem>;
  readonly foldBursts: boolean;
  readonly includeNonToolItems: boolean;
  readonly actionFilter: OrchestrationV2TraceItemAction | "failure" | null;
  readonly axis: TraceTimeAxis;
}): {
  readonly marks: TraceLaneMark[];
  readonly taskEntries: TraceTaskEntry[];
} {
  const sorted = [...input.items].sort(
    (left, right) => left.startMs - right.startMs || left.ordinal - right.ordinal,
  );
  const filtered = sorted.filter((item) => {
    if (input.actionFilter === "failure") return item.isFailure;
    if (input.actionFilter !== null) return item.action === input.actionFilter;
    if (!input.includeNonToolItems && !isToolTraceAction(item.action)) return false;
    return true;
  });

  // Group consecutive short same-action items into bursts when foldBursts is enabled.
  const groups: TraceTaskItem[][] = [];
  for (const item of filtered) {
    const previousGroup = groups.at(-1);
    if (
      input.foldBursts &&
      previousGroup !== undefined &&
      canFoldIntoBurst(
        previousGroup[0]!,
        item,
        previousGroup.reduce((maxEnd, entry) => Math.max(maxEnd, entry.endMs), 0),
      )
    ) {
      previousGroup.push(item);
    } else {
      groups.push([item]);
    }
  }

  const marks: TraceLaneMark[] = [];
  const taskEntries: TraceTaskEntry[] = [];
  let previousEndMs: number | null = null;

  for (const group of groups) {
    const first = group[0]!;
    const startMs = first.startMs;
    const endMs = group.reduce((maxEnd, entry) => Math.max(maxEnd, entry.endMs), startMs);

    if (previousEndMs !== null && startMs - previousEndMs > TRACE_IDLE_GAP_THRESHOLD_MS) {
      const durationMs = startMs - previousEndMs;
      taskEntries.push({
        kind: "gap",
        id: `${input.agentId}:gap:${previousEndMs}:${startMs}`,
        startMs: previousEndMs,
        endMs: startMs,
        durationMs,
        label: formatCompactGap(durationMs),
      });
    }
    previousEndMs = Math.max(previousEndMs ?? endMs, endMs);

    if (group.length === 1) {
      taskEntries.push({
        kind: "item",
        id: first.id,
        item: first,
      });
    } else {
      taskEntries.push({
        kind: "burst",
        id: `${input.agentId}:burst:${first.id}:${group.length}`,
        action: first.action,
        startMs,
        endMs,
        durationMs: Math.max(0, endMs - startMs),
        count: group.length,
        title: burstLabel(first.action, group.length),
        items: group,
      });
    }

    const combinedPaths = [...new Set(group.flatMap((entry) => entry.filePaths))].slice(0, 8);
    marks.push({
      id: group.length === 1 ? first.id : `${input.agentId}:mark:${first.id}:${group.length}`,
      primaryItemId: first.id,
      itemIds: group.map((entry) => entry.id),
      threadId: first.threadId,
      runId: first.runId,
      agentId: input.agentId,
      agentTitle: input.agentTitle,
      action: first.action,
      startMs,
      endMs,
      durationMs: Math.max(0, endMs - startMs),
      startRatio: input.axis.mapTimeToRatio(startMs),
      endRatio: input.axis.mapTimeToRatio(endMs),
      count: group.length,
      isFailure: group.some((entry) => entry.isFailure),
      isNoMatch: group.every((entry) => entry.isNoMatch),
      isActive: group.some((entry) => entry.isActive),
      title: group.length === 1 ? first.title : burstLabel(first.action, group.length),
      filePaths: combinedPaths,
      commandProgram: group.length === 1 ? first.commandProgram : undefined,
      exitCode: group.length === 1 ? first.exitCode : undefined,
      toolName: group.length === 1 ? first.toolName : undefined,
      toolSourceName: group.length === 1 ? first.toolSourceName : undefined,
      skillName: group.length === 1 ? first.skillName : undefined,
      childThreadId: group.length === 1 ? first.childThreadId : undefined,
      items: group,
    });
  }

  return { marks, taskEntries };
}

function buildTimeAxis(
  activeIntervals: ReadonlyArray<Interval>,
  fallbackMinMs: number,
  fallbackMaxMs: number,
): TraceTimeAxis {
  const bridged = bridgeIntervals(activeIntervals, TRACE_IDLE_GAP_THRESHOLD_MS);
  const clusters: Interval[] =
    bridged.length > 0
      ? bridged
      : [[fallbackMinMs, Math.max(fallbackMinMs + 1_000, fallbackMaxMs)]];

  const minMs = clusters[0]![0];
  const rawMaxMs = clusters.at(-1)![1];
  const maxMs = rawMaxMs > minMs ? rawMaxMs : minMs + 1_000;
  const normalizedClusters: Interval[] =
    clusters.length === 1 && clusters[0]![1] <= clusters[0]![0] ? [[minMs, maxMs]] : clusters;

  const activeDurationMs = Math.max(1, sumIntervalsMs(normalizedClusters));
  const gapCount = Math.max(0, normalizedClusters.length - 1);
  const totalGapShare = Math.min(
    TRACE_GAP_MAX_TOTAL_VISUAL_SHARE,
    gapCount * TRACE_GAP_VISUAL_WEIGHT,
  );
  const perGapShare = gapCount > 0 ? totalGapShare / gapCount : 0;
  const activeShare = 1 - totalGapShare;

  const segments: TraceAxisSegment[] = [];
  const gaps: TraceIdleGap[] = [];
  let cursorRatio = 0;

  for (let i = 0; i < normalizedClusters.length; i += 1) {
    const [segStart, segEnd] = normalizedClusters[i]!;
    const segDuration = Math.max(1, segEnd - segStart);
    const segShare = (segDuration / activeDurationMs) * activeShare;
    const startRatio = cursorRatio;
    const endRatio = i === normalizedClusters.length - 1 ? 1 : Math.min(1, startRatio + segShare);
    segments.push({ startMs: segStart, endMs: segEnd, startRatio, endRatio });
    cursorRatio = endRatio;

    if (i < normalizedClusters.length - 1) {
      const nextStart = normalizedClusters[i + 1]![0];
      const gapDuration = Math.max(0, nextStart - segEnd);
      const gapStartRatio = cursorRatio;
      const gapEndRatio = Math.min(1, gapStartRatio + perGapShare);
      gaps.push({
        id: `gap:${segEnd}:${nextStart}`,
        startMs: segEnd,
        endMs: nextStart,
        durationMs: gapDuration,
        label: formatCompactGap(gapDuration),
        startRatio: gapStartRatio,
        endRatio: gapEndRatio,
      });
      cursorRatio = gapEndRatio;
    }
  }

  const mapTimeToRatio = (timeMs: number): number => {
    if (segments.length === 0) return 0;
    if (timeMs <= segments[0]!.startMs) return 0;
    const lastSeg = segments.at(-1)!;
    if (timeMs >= lastSeg.endMs) return 1;

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      if (timeMs <= seg.endMs) {
        const span = Math.max(1, seg.endMs - seg.startMs);
        const fraction = Math.max(0, Math.min(1, (timeMs - seg.startMs) / span));
        return seg.startRatio + fraction * (seg.endRatio - seg.startRatio);
      }
      const gap = gaps[i];
      if (gap !== undefined && timeMs < gap.endMs) {
        const span = Math.max(1, gap.endMs - gap.startMs);
        const fraction = Math.max(0, Math.min(1, (timeMs - gap.startMs) / span));
        return gap.startRatio + fraction * (gap.endRatio - gap.startRatio);
      }
    }
    return 1;
  };

  // Build evenly spaced ticks across active segments without colliding with gap markers.
  const ticks: TraceAxisTick[] = [];
  const gapCenters = gaps.map((gap) => (gap.startRatio + gap.endRatio) / 2);
  let cumulativeActiveMs = 0;
  const desiredTicks = 5;
  for (const seg of segments) {
    const segSpan = seg.endMs - seg.startMs;
    const segVisual = seg.endRatio - seg.startRatio;
    const segTicks = Math.max(1, Math.round(segVisual * desiredTicks));
    for (let step = 0; step <= segTicks; step += 1) {
      const frac = segTicks === 0 ? 0 : step / segTicks;
      const timeMs = seg.startMs + frac * segSpan;
      const elapsedActiveMs = cumulativeActiveMs + frac * segSpan;
      const ratio = seg.startRatio + frac * segVisual;
      if (gapCenters.some((center) => Math.abs(ratio - center) < 0.095)) continue;
      const lastTick = ticks.at(-1);
      if (lastTick !== undefined && ratio - lastTick.ratio < 0.12) continue;
      ticks.push({
        ratio,
        timeMs,
        elapsedActiveMs,
        label: elapsedActiveMs < 500 ? "0s" : `+${formatCompactDuration(elapsedActiveMs)}`,
      });
    }
    cumulativeActiveMs += segSpan;
  }

  return {
    minMs,
    maxMs,
    activeDurationMs,
    segments,
    gaps,
    ticks,
    mapTimeToRatio,
  };
}

function resolveAgentLiveness(input: {
  readonly status: string;
  readonly hasWaitingRequest: boolean;
  readonly lastActivityMs: number | null;
  readonly nowMs: number;
}): { readonly liveness: TraceAgentLiveness; readonly quietDurationMs: number | null } {
  if (input.hasWaitingRequest || input.status === "waiting") {
    return { liveness: "waiting", quietDurationMs: null };
  }
  const active =
    input.status === "running" ||
    input.status === "pending" ||
    input.status === "starting" ||
    input.status === "preparing" ||
    input.status === "queued";
  if (active) {
    if (input.lastActivityMs !== null) {
      const quietMs = Math.max(0, input.nowMs - input.lastActivityMs);
      if (quietMs >= TRACE_STALLED_THRESHOLD_MS) {
        return { liveness: "stalled", quietDurationMs: quietMs };
      }
      if (quietMs >= TRACE_QUIET_THRESHOLD_MS) {
        return { liveness: "quiet", quietDurationMs: quietMs };
      }
    }
    return { liveness: "running", quietDurationMs: null };
  }
  if (input.status === "failed") return { liveness: "failed", quietDurationMs: null };
  if (input.status === "cancelled" || input.status === "interrupted") {
    return { liveness: "cancelled", quietDurationMs: null };
  }
  if (input.status === "completed") return { liveness: "completed", quietDurationMs: null };
  return { liveness: "idle", quietDurationMs: null };
}

function buildDescendantNodeSet(
  rootNodeId: NodeId,
  nodes: ReadonlyArray<OrchestrationV2TraceNode>,
): Set<NodeId> {
  const childrenByParent = new Map<NodeId, NodeId[]>();
  for (const node of nodes) {
    if (node.parentNodeId === null) continue;
    const list = childrenByParent.get(node.parentNodeId);
    if (list) list.push(node.id);
    else childrenByParent.set(node.parentNodeId, [node.id]);
  }
  const result = new Set<NodeId>([rootNodeId]);
  const stack: NodeId[] = [rootNodeId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const childId of childrenByParent.get(current) ?? []) {
      if (result.has(childId)) continue;
      result.add(childId);
      stack.push(childId);
    }
  }
  return result;
}

interface DraftAgentNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly kind: TraceAgentRow["kind"];
  readonly depth: number;
  readonly title: string;
  readonly model: string | null;
  readonly driver: ProviderDriverKind | null;
  readonly threadId: ThreadId | null;
  readonly subagentId: NodeId | null;
  readonly remoteLabel: string | undefined;
  readonly status: string;
  readonly hasWaitingRequest: boolean;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly lastActivityMs: number | null;
  readonly items: ReadonlyArray<TraceTaskItem>;
  readonly tokens: TraceTokenTotals;
  readonly directSubagentCount: number;
  readonly children: DraftAgentNode[];
}

function resolveThreadStatus(
  thread: OrchestrationV2TraceThread,
  items: ReadonlyArray<TraceTaskItem>,
): { readonly status: string; readonly hasWaitingRequest: boolean } {
  const hasWaitingRequest =
    thread.runtimeRequests.some((req) => req.status === "pending") ||
    items.some((item) => WAITING_ITEM_ACTIONS.has(item.action) && item.isActive);
  if (hasWaitingRequest) return { status: "waiting", hasWaitingRequest: true };

  const activeRun = thread.runs.find(
    (run) =>
      run.status === "running" ||
      run.status === "starting" ||
      run.status === "preparing" ||
      run.status === "queued" ||
      run.status === "waiting",
  );
  if (activeRun !== undefined) {
    return { status: activeRun.status, hasWaitingRequest: activeRun.status === "waiting" };
  }
  if (items.some((item) => item.isActive)) {
    return { status: "running", hasWaitingRequest: false };
  }
  const latestRun = thread.runs.at(-1);
  if (latestRun !== undefined) {
    return { status: latestRun.status, hasWaitingRequest: false };
  }
  if (items.some((item) => item.isFailure)) {
    return { status: "failed", hasWaitingRequest: false };
  }
  return { status: items.length > 0 ? "completed" : "idle", hasWaitingRequest: false };
}

function computeSpanFromData(input: {
  readonly explicitStartMs: number | null;
  readonly explicitEndMs: number | null;
  readonly runs: ReadonlyArray<OrchestrationV2TraceRun>;
  readonly items: ReadonlyArray<TraceTaskItem>;
  readonly isActive: boolean;
  readonly nowMs: number;
}): {
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly lastActivityMs: number | null;
} {
  let startMs = input.explicitStartMs;
  let endMs = input.explicitEndMs;
  let lastActivityMs: number | null = null;

  const pushStart = (ms: number | null) => {
    if (ms === null) return;
    startMs = startMs === null ? ms : Math.min(startMs, ms);
  };
  const pushEnd = (ms: number | null) => {
    if (ms === null) return;
    endMs = endMs === null ? ms : Math.max(endMs, ms);
  };
  const pushActivity = (ms: number | null) => {
    if (ms === null) return;
    lastActivityMs = lastActivityMs === null ? ms : Math.max(lastActivityMs, ms);
  };

  for (const run of input.runs) {
    const runStart = toEpochMs(run.startedAt) ?? toEpochMs(run.createdAt);
    const runEnd = toEpochMs(run.completedAt);
    pushStart(runStart);
    pushActivity(runStart);
    if (runEnd !== null) {
      pushEnd(runEnd);
      pushActivity(runEnd);
    }
  }
  for (const item of input.items) {
    pushStart(item.startMs);
    pushEnd(item.endMs);
    pushActivity(item.isActive ? item.startMs : item.endMs);
  }
  if (input.isActive && startMs !== null) {
    endMs = Math.max(endMs ?? startMs, input.nowMs);
  }
  if (startMs !== null && endMs === null) {
    endMs = startMs;
  }
  return { startMs, endMs, lastActivityMs };
}

function collectRunIntervals(
  thread: OrchestrationV2TraceThread,
  items: ReadonlyArray<TraceTaskItem>,
  nowMs: number,
): Interval[] {
  const intervals: Interval[] = [];
  for (const run of thread.runs) {
    const start = toEpochMs(run.startedAt) ?? toEpochMs(run.createdAt);
    if (start === null) continue;
    const isRunActive =
      run.status === "running" ||
      run.status === "starting" ||
      run.status === "preparing" ||
      run.status === "waiting" ||
      run.status === "queued";
    const end = toEpochMs(run.completedAt) ?? (isRunActive ? nowMs : null);
    if (end !== null && end > start) {
      intervals.push([start, end]);
    }
  }
  // Also include provider turn spans and item spans so threads with missing run timestamps still break down cleanly.
  for (const turn of thread.providerTurns) {
    const start = toEpochMs(turn.startedAt);
    if (start === null) continue;
    const isTurnActive = turn.status === "running" || turn.status === "pending";
    const end = toEpochMs(turn.completedAt) ?? (isTurnActive ? nowMs : start);
    if (end > start) intervals.push([start, end]);
  }
  for (const item of items) {
    if (item.endMs > item.startMs) intervals.push([item.startMs, item.endMs]);
  }
  for (const subagent of thread.subagents) {
    const start = toEpochMs(subagent.startedAt);
    if (start === null) continue;
    const active =
      subagent.status === "running" ||
      subagent.status === "pending" ||
      subagent.status === "waiting";
    const end = toEpochMs(subagent.completedAt) ?? (active ? nowMs : toEpochMs(subagent.updatedAt));
    if (end !== null && end > start) intervals.push([start, end]);
  }
  return normalizeIntervals(intervals);
}

function collectWaitingIntervals(
  thread: OrchestrationV2TraceThread,
  items: ReadonlyArray<TraceTaskItem>,
  nowMs: number,
): Interval[] {
  const intervals: Interval[] = [];
  for (const request of thread.runtimeRequests) {
    if (request.kind === "dynamic_tool_call" || request.kind === "auth_refresh") continue;
    const start = toEpochMs(request.createdAt);
    if (start === null) continue;
    const end = toEpochMs(request.resolvedAt) ?? (request.status === "pending" ? nowMs : start);
    if (end > start) intervals.push([start, end]);
  }
  for (const item of items) {
    if (!WAITING_ITEM_ACTIONS.has(item.action)) continue;
    if (item.endMs > item.startMs) intervals.push([item.startMs, item.endMs]);
  }
  return normalizeIntervals(intervals);
}

function collectToolIntervals(items: ReadonlyArray<TraceTaskItem>): Interval[] {
  const intervals: Interval[] = [];
  for (const item of items) {
    if (!TOOL_TIME_ACTIONS.has(item.action)) continue;
    if (item.endMs > item.startMs) intervals.push([item.startMs, item.endMs]);
  }
  return normalizeIntervals(intervals);
}

function collectDelegatedIntervals(thread: OrchestrationV2TraceThread, nowMs: number): Interval[] {
  const intervals: Interval[] = [];
  for (const subagent of thread.subagents) {
    const start = toEpochMs(subagent.startedAt);
    if (start === null) continue;
    const active =
      subagent.status === "running" ||
      subagent.status === "pending" ||
      subagent.status === "waiting";
    const end = toEpochMs(subagent.completedAt) ?? (active ? nowMs : toEpochMs(subagent.updatedAt));
    if (end !== null && end > start) intervals.push([start, end]);
  }
  return normalizeIntervals(intervals);
}

/**
 * Pure aggregation over an OrchestrationV2ThreadTrace: builds agent tree, compressed time axis,
 * per-agent lanes with burst folding, wall-time breakdown, tool & command insights, and file heatmap.
 */
export function aggregateThreadTrace(
  trace: OrchestrationV2ThreadTrace,
  options: AggregateThreadTraceOptions,
): ThreadTraceSummary {
  const nowMs = options.nowMs;
  const foldBursts = options.foldBursts ?? true;
  const includeNonToolItems = options.includeNonToolItems ?? false;
  const workspaceRoot = options.workspaceRoot ?? null;
  const collapsedAgentIds = options.collapsedAgentIds ?? new Set<string>();
  const actionFilter = options.actionFilter ?? null;
  const resolve = options.resolve ?? mFallback;

  const threadById = new Map<ThreadId, OrchestrationV2TraceThread>();
  for (const thread of trace.threads) {
    threadById.set(thread.threadId, thread);
  }
  const rootThread = threadById.get(trace.rootThreadId) ?? trace.threads[0];
  if (rootThread === undefined) {
    const emptyAxis = buildTimeAxis([], nowMs, nowMs + 1_000);
    return {
      rootThreadId: trace.rootThreadId,
      isActive: false,
      truncated: trace.truncated,
      hasTruncatedItems: false,
      timeBreakdown: {
        activeWallMs: 0,
        totalSpanMs: 0,
        idleGapMs: 0,
        modelMs: 0,
        toolsMs: 0,
        waitingMs: 0,
        delegatedMs: 0,
        subagentWorkMs: 0,
        parallelismRatio: 1,
      },
      axis: emptyAxis,
      counts: emptyCounts(),
      tokens: emptyTokens(),
      agents: [],
      allAgentCount: 0,
      activeAgentCount: 0,
      failedAgentCount: 0,
      files: [],
      actionInsights: [],
      commandInsights: [],
      mcpInsights: [],
      skillInsights: [],
      failedItems: [],
    };
  }

  // Convert items per thread once.
  const taskItemsByThreadId = new Map<ThreadId, TraceTaskItem[]>();
  for (const thread of trace.threads) {
    taskItemsByThreadId.set(
      thread.threadId,
      thread.items.map((item) => buildTaskItem(item, nowMs, workspaceRoot)),
    );
  }

  const visitedThreadIds = new Set<ThreadId>();

  const buildWorkflowAgentNode = (
    parentId: string,
    depth: number,
    subagent: OrchestrationV2TraceSubagent,
    agent: OrchestrationV2TraceWorkflowAgent,
  ): DraftAgentNode => {
    const childThread =
      agent.childThreadId !== undefined && !visitedThreadIds.has(agent.childThreadId)
        ? threadById.get(agent.childThreadId)
        : undefined;
    if (childThread !== undefined) {
      return buildThreadAgentNode({
        thread: childThread,
        agentId: `wf:${subagent.id}:${agent.index}:${childThread.threadId}`,
        parentId,
        kind: "workflow_agent",
        depth,
        overrideTitle: agent.label,
        overrideModel: agent.model ?? childThread.model,
        subagentId: subagent.id,
        fallbackTokens: agent.totalTokens,
        explicitStartMs: agent.startedAt ?? agent.queuedAt ?? null,
        explicitEndMs: agent.completedAt ?? null,
        explicitStatus: agent.state,
      });
    }
    const active = agent.state === "running" || agent.state === "queued";
    const startMs = agent.startedAt ?? agent.queuedAt ?? toEpochMs(subagent.startedAt);
    const endMs =
      agent.completedAt ??
      (active && startMs !== null
        ? Math.max(startMs, nowMs)
        : startMs !== null && agent.durationMs !== undefined
          ? startMs + agent.durationMs
          : startMs);
    return {
      id: `wf:${subagent.id}:${agent.index}`,
      parentId,
      kind: "workflow_agent",
      depth,
      title: agent.phaseTitle ? `${agent.label} · ${agent.phaseTitle}` : agent.label,
      model: agent.model ?? subagent.executedModel ?? subagent.model,
      driver: subagent.driver,
      threadId: agent.childThreadId ?? null,
      subagentId: subagent.id,
      remoteLabel: undefined,
      status: agent.state,
      hasWaitingRequest: false,
      startMs,
      endMs,
      lastActivityMs: endMs ?? startMs,
      items: [],
      tokens: {
        ...emptyTokens(),
        totalTokens: agent.totalTokens ?? 0,
      },
      directSubagentCount: 0,
      children: [],
    };
  };

  const buildThreadAgentNode = (params: {
    readonly thread: OrchestrationV2TraceThread;
    readonly agentId: string;
    readonly parentId: string | null;
    readonly kind: TraceAgentRow["kind"];
    readonly depth: number;
    readonly overrideTitle?: string | null | undefined;
    readonly overrideModel?: string | null | undefined;
    readonly subagentId: NodeId | null;
    readonly fallbackTokens?: number | undefined;
    readonly explicitStartMs?: number | null | undefined;
    readonly explicitEndMs?: number | null | undefined;
    readonly explicitStatus?: string | undefined;
  }): DraftAgentNode => {
    const { thread } = params;
    visitedThreadIds.add(thread.threadId);
    const allThreadItems = taskItemsByThreadId.get(thread.threadId) ?? [];

    // Identify items owned by inline provider-native subagents (those without a child thread).
    const nodeIdByItemId = new Map<TurnItemId, NodeId | null>();
    for (const raw of thread.items) {
      nodeIdByItemId.set(raw.id, raw.nodeId);
    }
    const nativeSubagentItemIds = new Set<TurnItemId>();
    const nativeItemsBySubagentId = new Map<NodeId, TraceTaskItem[]>();
    for (const subagent of thread.subagents) {
      if (subagent.childThreadId !== null) continue;
      if (subagent.workflowAgents && subagent.workflowAgents.length > 0) continue;
      const descendantNodes = buildDescendantNodeSet(subagent.id, thread.nodes);
      const owned = allThreadItems.filter((item) => {
        if (item.type === "subagent" || item.id === (subagent.id as string)) return false;
        const itemNodeId = nodeIdByItemId.get(item.id);
        return itemNodeId !== null && itemNodeId !== undefined && descendantNodes.has(itemNodeId);
      });
      if (owned.length > 0) {
        nativeItemsBySubagentId.set(subagent.id, owned);
        for (const item of owned) nativeSubagentItemIds.add(item.id);
      }
    }

    const ownItems = allThreadItems.filter((item) => !nativeSubagentItemIds.has(item.id));
    const resolvedState = resolveThreadStatus(thread, ownItems);
    const status =
      resolvedState.hasWaitingRequest ||
      resolvedState.status === "running" ||
      params.explicitStatus === undefined
        ? resolvedState.status
        : params.explicitStatus;
    const isActive =
      status === "running" ||
      status === "pending" ||
      status === "starting" ||
      status === "preparing" ||
      status === "waiting" ||
      status === "queued";

    const span = computeSpanFromData({
      explicitStartMs: params.explicitStartMs ?? null,
      explicitEndMs: params.explicitEndMs ?? null,
      runs: thread.runs,
      items: ownItems,
      isActive,
      nowMs,
    });

    const computedTokens = computeThreadTokens(thread.providerTurns);
    const tokens =
      computedTokens.totalTokens === 0 && params.fallbackTokens !== undefined
        ? { ...computedTokens, totalTokens: params.fallbackTokens }
        : computedTokens;

    const children: DraftAgentNode[] = [];
    const sortedSubagents = [...thread.subagents].sort((left, right) => {
      const leftMs = toEpochMs(left.startedAt) ?? toEpochMs(left.updatedAt) ?? 0;
      const rightMs = toEpochMs(right.startedAt) ?? toEpochMs(right.updatedAt) ?? 0;
      return leftMs - rightMs || left.id.localeCompare(right.id);
    });

    for (const subagent of sortedSubagents) {
      const subStart = toEpochMs(subagent.startedAt);
      const subEnd = toEpochMs(subagent.completedAt);
      const subUpdated = toEpochMs(subagent.updatedAt);

      if (subagent.workflowAgents && subagent.workflowAgents.length > 0) {
        const wfId = `subagent:${subagent.id}`;
        const wfChildren = subagent.workflowAgents.map((agent) =>
          buildWorkflowAgentNode(wfId, params.depth + 2, subagent, agent),
        );
        const wfActive =
          subagent.status === "running" ||
          subagent.status === "pending" ||
          subagent.status === "waiting" ||
          wfChildren.some((c) => c.status === "running" || c.status === "queued");
        const childStart = wfChildren.reduce<number | null>(
          (min, c) =>
            c.startMs === null ? min : min === null ? c.startMs : Math.min(min, c.startMs),
          subStart,
        );
        const childEnd = wfChildren.reduce<number | null>(
          (max, c) => (c.endMs === null ? max : max === null ? c.endMs : Math.max(max, c.endMs)),
          subEnd,
        );
        children.push({
          id: wfId,
          parentId: params.agentId,
          kind: "workflow",
          depth: params.depth + 1,
          title: subagent.workflowName ?? subagent.title ?? resolve(msg("Workflow")),
          model: subagent.executedModel ?? subagent.model,
          driver: subagent.driver,
          threadId: subagent.childThreadId,
          subagentId: subagent.id,
          remoteLabel: subagent.remoteChildLabel,
          status: subagent.status,
          hasWaitingRequest: subagent.status === "waiting",
          startMs: childStart,
          endMs:
            wfActive && childStart !== null
              ? Math.max(childEnd ?? childStart, nowMs)
              : (childEnd ?? subUpdated),
          lastActivityMs: subUpdated ?? childEnd ?? childStart,
          items: [],
          tokens: {
            ...emptyTokens(),
            // Avoid double-counting when workflow children already carry token totals.
            totalTokens: wfChildren.some((c) => c.tokens.totalTokens > 0)
              ? 0
              : (subagent.workflowTotalTokens ?? 0),
          },
          directSubagentCount: wfChildren.length,
          children: wfChildren,
        });
        continue;
      }

      if (subagent.childThreadId !== null && !visitedThreadIds.has(subagent.childThreadId)) {
        const childThread = threadById.get(subagent.childThreadId);
        if (childThread !== undefined) {
          children.push(
            buildThreadAgentNode({
              thread: childThread,
              agentId: `subagent:${subagent.id}:${childThread.threadId}`,
              parentId: params.agentId,
              kind: "subagent",
              depth: params.depth + 1,
              overrideTitle: subagent.title ?? childThread.title,
              overrideModel: subagent.executedModel ?? subagent.model ?? childThread.model,
              subagentId: subagent.id,
              explicitStartMs: subStart,
              explicitEndMs: subEnd,
              explicitStatus: subagent.status,
            }),
          );
          continue;
        }
      }

      const ownedItems = nativeItemsBySubagentId.get(subagent.id) ?? [];
      const subActive =
        subagent.status === "running" ||
        subagent.status === "pending" ||
        subagent.status === "waiting";
      const subSpan = computeSpanFromData({
        explicitStartMs: subStart ?? subUpdated,
        explicitEndMs: subEnd ?? (subActive ? nowMs : subUpdated),
        runs: [],
        items: ownedItems,
        isActive: subActive,
        nowMs,
      });

      children.push({
        id: `subagent:${subagent.id}`,
        parentId: params.agentId,
        kind: subagent.remoteChildLabel !== undefined ? "remote" : "subagent",
        depth: params.depth + 1,
        title:
          subagent.title ??
          (subagent.remoteChildLabel
            ? resolve(msg`Remote (${{ label: subagent.remoteChildLabel }})`)
            : resolve(msg("Subagent"))),
        model: subagent.executedModel ?? subagent.model,
        driver: subagent.driver,
        threadId: subagent.childThreadId ?? subagent.remoteChildThreadId ?? null,
        subagentId: subagent.id,
        remoteLabel: subagent.remoteChildLabel,
        status: subagent.status,
        hasWaitingRequest: subagent.status === "waiting",
        startMs: subSpan.startMs,
        endMs: subSpan.endMs,
        lastActivityMs: subSpan.lastActivityMs ?? subUpdated,
        items: ownedItems,
        tokens: emptyTokens(),
        directSubagentCount: 0,
        children: [],
      });
    }

    return {
      id: params.agentId,
      parentId: params.parentId,
      kind: params.kind,
      depth: params.depth,
      title: params.overrideTitle ?? thread.title,
      model: params.overrideModel ?? thread.model,
      driver: thread.driver,
      threadId: thread.threadId,
      subagentId: params.subagentId,
      remoteLabel: undefined,
      status,
      hasWaitingRequest: resolvedState.hasWaitingRequest,
      startMs: span.startMs,
      endMs: span.endMs,
      lastActivityMs: span.lastActivityMs ?? toEpochMs(thread.updatedAt),
      items: ownItems,
      tokens,
      directSubagentCount: children.length,
      children,
    };
  };

  const rootDraft = buildThreadAgentNode({
    thread: rootThread,
    agentId: `root:${rootThread.threadId}`,
    parentId: null,
    kind: "root",
    depth: 0,
    subagentId: null,
  });

  // Collect all active intervals across the entire tree for the shared compressed time axis.
  const allActiveIntervals: Interval[] = [];
  const allDraftNodes: DraftAgentNode[] = [];
  const walkAll = (node: DraftAgentNode) => {
    allDraftNodes.push(node);
    if (node.startMs !== null && node.endMs !== null && node.endMs > node.startMs) {
      if (node.kind !== "root") {
        allActiveIntervals.push([node.startMs, node.endMs]);
      }
    }
    for (const item of node.items) {
      if (item.endMs > item.startMs) allActiveIntervals.push([item.startMs, item.endMs]);
      else allActiveIntervals.push([item.startMs, item.startMs + 1]);
    }
    for (const child of node.children) walkAll(child);
  };
  walkAll(rootDraft);

  for (const thread of trace.threads) {
    const items = taskItemsByThreadId.get(thread.threadId) ?? [];
    for (const interval of collectRunIntervals(thread, items, nowMs)) {
      allActiveIntervals.push(interval);
    }
  }

  const fallbackMinMs =
    toEpochMs(rootThread.createdAt) ??
    allDraftNodes.find((n) => n.startMs !== null)?.startMs ??
    nowMs;
  const fallbackMaxMs = Math.max(
    fallbackMinMs + 1_000,
    toEpochMs(rootThread.updatedAt) ?? fallbackMinMs + 1_000,
  );
  const axis = buildTimeAxis(allActiveIntervals, fallbackMinMs, fallbackMaxMs);

  // Wall-time breakdown on the root thread using exact non-overlapping interval algebra.
  const rootItems = taskItemsByThreadId.get(rootThread.threadId) ?? [];
  const rawRootRunIntervals = collectRunIntervals(rootThread, rootItems, nowMs);
  const activeRunIntervals = bridgeIntervals(rawRootRunIntervals, 0);
  const activeWallMs = sumIntervalsMs(activeRunIntervals);

  const waitingIntervals = intersectIntervals(
    activeRunIntervals,
    collectWaitingIntervals(rootThread, rootItems, nowMs),
  );
  const toolIntervals = subtractIntervals(
    intersectIntervals(activeRunIntervals, collectToolIntervals(rootItems)),
    waitingIntervals,
  );
  const delegatedIntervals = subtractIntervals(
    intersectIntervals(activeRunIntervals, collectDelegatedIntervals(rootThread, nowMs)),
    normalizeIntervals([...waitingIntervals, ...toolIntervals]),
  );
  const modelIntervals = subtractIntervals(
    activeRunIntervals,
    normalizeIntervals([...waitingIntervals, ...toolIntervals, ...delegatedIntervals]),
  );

  const waitingMs = sumIntervalsMs(waitingIntervals);
  const toolsMs = sumIntervalsMs(toolIntervals);
  const delegatedMs = sumIntervalsMs(delegatedIntervals);
  const modelMs = sumIntervalsMs(modelIntervals);
  const totalSpanMs = Math.max(0, axis.maxMs - axis.minMs);
  const idleGapMs = axis.gaps.reduce((sum, gap) => sum + gap.durationMs, 0);

  let subagentWorkMs = 0;
  for (const node of allDraftNodes) {
    if (node.kind === "root" || node.kind === "workflow") continue;
    if (node.startMs !== null && node.endMs !== null && node.endMs > node.startMs) {
      subagentWorkMs += node.endMs - node.startMs;
    }
  }
  const totalWorkMs = activeWallMs + subagentWorkMs;
  const parallelismRatio =
    activeWallMs > 0 ? Math.max(1, Math.round((totalWorkMs / activeWallMs) * 10) / 10) : 1;

  // Flatten agent tree respecting collapsedAgentIds, while aggregating global metrics across ALL agents.
  const visibleAgents: TraceAgentRow[] = [];
  let globalCounts = emptyCounts();
  let globalTokens = emptyTokens();
  let activeAgentCount = 0;
  let failedAgentCount = 0;

  const actionInsightMap = new Map<
    OrchestrationV2TraceItemAction,
    { count: number; failures: number; noMatches: number; totalDurationMs: number }
  >();
  const commandInsightMap = new Map<
    string,
    { count: number; failures: number; noMatches: number; totalDurationMs: number }
  >();
  const mcpInsightMap = new Map<
    string,
    { sourceName: string | undefined; count: number; failures: number; totalDurationMs: number }
  >();
  const skillInsightMap = new Map<
    string,
    { count: number; failures: number; totalDurationMs: number }
  >();
  const failedItems: TraceFailedItemEntry[] = [];

  const fileMap = new Map<
    string,
    {
      reads: number;
      writes: number;
      additions: number;
      deletions: number;
      agents: Map<string, { agentTitle: string; depth: number; reads: number; writes: number }>;
      latestRunId: RunId | null;
      latestWriteItemId: TurnItemId | null;
      latestWriteThreadId: ThreadId | null;
      latestItemId: TurnItemId;
      latestItemThreadId: ThreadId;
      lastTouchedMs: number;
    }
  >();

  const visitDraft = (node: DraftAgentNode, parentVisible: boolean) => {
    const { liveness, quietDurationMs } = resolveAgentLiveness({
      status: node.status,
      hasWaitingRequest: node.hasWaitingRequest,
      lastActivityMs: node.lastActivityMs,
      nowMs,
    });
    const isActive =
      liveness === "running" ||
      liveness === "waiting" ||
      liveness === "quiet" ||
      liveness === "stalled";
    if (isActive) activeAgentCount += 1;
    if (liveness === "failed") failedAgentCount += 1;

    const counts = countTaskItems(node.items, node.directSubagentCount);
    globalCounts = {
      reads: globalCounts.reads + counts.reads,
      edits: globalCounts.edits + counts.edits,
      commands: globalCounts.commands + counts.commands,
      searches: globalCounts.searches + counts.searches,
      web: globalCounts.web + counts.web,
      mcp: globalCounts.mcp + counts.mcp,
      skills: globalCounts.skills + counts.skills,
      subagents: globalCounts.subagents + counts.subagents,
      compactions: globalCounts.compactions + counts.compactions,
      approvals: globalCounts.approvals + counts.approvals,
      userInputs: globalCounts.userInputs + counts.userInputs,
      failures: globalCounts.failures + counts.failures,
      searchNoMatches: globalCounts.searchNoMatches + counts.searchNoMatches,
      totalTools: globalCounts.totalTools + counts.totalTools,
      totalItems: globalCounts.totalItems + counts.totalItems,
    };
    globalTokens = addTokens(globalTokens, node.tokens);

    for (const item of node.items) {
      if (isToolTraceAction(item.action)) {
        const entry = actionInsightMap.get(item.action) ?? {
          count: 0,
          failures: 0,
          noMatches: 0,
          totalDurationMs: 0,
        };
        entry.count += 1;
        if (item.isFailure) entry.failures += 1;
        if (item.isNoMatch) entry.noMatches += 1;
        entry.totalDurationMs += item.durationMs;
        actionInsightMap.set(item.action, entry);
      }

      if (item.action === "command" && item.commandProgram) {
        const key = item.commandProgram;
        const entry = commandInsightMap.get(key) ?? {
          count: 0,
          failures: 0,
          noMatches: 0,
          totalDurationMs: 0,
        };
        entry.count += 1;
        if (item.isFailure) entry.failures += 1;
        if (item.isNoMatch) entry.noMatches += 1;
        entry.totalDurationMs += item.durationMs;
        commandInsightMap.set(key, entry);
      }

      if (item.action === "mcp" && item.toolName) {
        const key = item.toolName;
        const entry = mcpInsightMap.get(key) ?? {
          sourceName: item.toolSourceName,
          count: 0,
          failures: 0,
          totalDurationMs: 0,
        };
        entry.count += 1;
        if (item.isFailure) entry.failures += 1;
        entry.totalDurationMs += item.durationMs;
        mcpInsightMap.set(key, entry);
      }

      if (item.action === "skill" && item.skillName) {
        const key = item.skillName;
        const entry = skillInsightMap.get(key) ?? {
          count: 0,
          failures: 0,
          totalDurationMs: 0,
        };
        entry.count += 1;
        if (item.isFailure) entry.failures += 1;
        entry.totalDurationMs += item.durationMs;
        skillInsightMap.set(key, entry);
      }

      if (item.isFailure) {
        failedItems.push({
          ...item,
          agentId: node.id,
          agentTitle: node.title,
        });
      }

      if ((item.action === "read" || item.action === "edit") && item.filePaths.length > 0) {
        const isWrite = item.action === "edit";
        for (const filePath of item.filePaths) {
          let record = fileMap.get(filePath);
          if (record === undefined) {
            record = {
              reads: 0,
              writes: 0,
              additions: 0,
              deletions: 0,
              agents: new Map(),
              latestRunId: null,
              latestWriteItemId: null,
              latestWriteThreadId: null,
              latestItemId: item.id,
              latestItemThreadId: item.threadId,
              lastTouchedMs: item.endMs,
            };
            fileMap.set(filePath, record);
          }
          if (isWrite) {
            record.writes += 1;
            if (item.filePaths.length === 1) {
              record.additions += item.additions ?? 0;
              record.deletions += item.deletions ?? 0;
            }
            if (item.threadId === rootThread.threadId && item.runId !== null) {
              record.latestRunId = item.runId;
            }
            record.latestWriteItemId = item.id;
            record.latestWriteThreadId = item.threadId;
          } else {
            record.reads += 1;
          }
          if (item.endMs >= record.lastTouchedMs) {
            record.lastTouchedMs = item.endMs;
            record.latestItemId = item.id;
            record.latestItemThreadId = item.threadId;
          }
          const agentTouch = record.agents.get(node.id) ?? {
            agentTitle: node.title,
            depth: node.depth,
            reads: 0,
            writes: 0,
          };
          if (isWrite) agentTouch.writes += 1;
          else agentTouch.reads += 1;
          record.agents.set(node.id, agentTouch);
        }
      }
    }

    const collapsed = collapsedAgentIds.has(node.id);
    if (parentVisible) {
      const { marks, taskEntries } = buildTaskEntriesAndMarks({
        agentId: node.id,
        agentTitle: node.title,
        items: node.items,
        foldBursts,
        includeNonToolItems,
        actionFilter,
        axis,
      });

      const durationMs =
        node.startMs !== null && node.endMs !== null ? Math.max(0, node.endMs - node.startMs) : 0;

      visibleAgents.push({
        id: node.id,
        parentId: node.parentId,
        kind: node.kind,
        depth: node.depth,
        title: node.title,
        model: node.model,
        driver: node.driver,
        threadId: node.threadId,
        subagentId: node.subagentId,
        remoteLabel: node.remoteLabel,
        liveness,
        isActive,
        startMs: node.startMs,
        endMs: node.endMs,
        durationMs,
        startRatio: node.startMs !== null ? axis.mapTimeToRatio(node.startMs) : null,
        endRatio: node.endMs !== null ? axis.mapTimeToRatio(node.endMs) : null,
        lastActivityMs: node.lastActivityMs,
        quietDurationMs,
        hasChildren: node.children.length > 0,
        childCount: node.children.length,
        collapsed,
        counts,
        tokens: node.tokens,
        marks,
        taskEntries,
      });
    }

    const childrenVisible = parentVisible && !collapsed;
    for (const child of node.children) {
      visitDraft(child, childrenVisible);
    }
  };

  visitDraft(rootDraft, true);

  let maxTouches = 0;
  for (const record of fileMap.values()) {
    const touches = record.reads + record.writes;
    if (touches > maxTouches) maxTouches = touches;
  }

  const files: TraceFileActivity[] = [...fileMap.entries()]
    .map(([path, record]): TraceFileActivity => {
      const totalTouches = record.reads + record.writes;
      return {
        path,
        reads: record.reads,
        writes: record.writes,
        totalTouches,
        additions: record.additions,
        deletions: record.deletions,
        heat: maxTouches > 0 ? totalTouches / maxTouches : 0,
        agents: [...record.agents.entries()]
          .map(([agentId, info]) => ({
            agentId,
            agentTitle: info.agentTitle,
            depth: info.depth,
            reads: info.reads,
            writes: info.writes,
          }))
          .sort((left, right) => right.writes - left.writes || right.reads - left.reads),
        latestRunId: record.latestRunId,
        latestWriteItemId: record.latestWriteItemId,
        latestWriteThreadId: record.latestWriteThreadId,
        latestItemId: record.latestItemId,
        latestItemThreadId: record.latestItemThreadId,
        lastTouchedMs: record.lastTouchedMs,
      };
    })
    .sort(
      (left, right) =>
        right.totalTouches - left.totalTouches ||
        right.writes - left.writes ||
        left.path.localeCompare(right.path),
    );

  const actionInsights: TraceActionInsight[] = [...actionInsightMap.entries()]
    .map(([action, entry]) => ({ action, ...entry }))
    .sort((left, right) => right.count - left.count);

  const commandInsights: TraceCommandInsight[] = [...commandInsightMap.entries()]
    .map(([program, entry]) => ({ program, ...entry }))
    .sort((left, right) => right.count - left.count || left.program.localeCompare(right.program));

  const mcpInsights: TraceNamedToolInsight[] = [...mcpInsightMap.entries()]
    .map(([name, entry]) => ({ name, ...entry }))
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));

  const skillInsights: TraceNamedToolInsight[] = [...skillInsightMap.entries()]
    .map(([name, entry]) => ({ name, sourceName: undefined, ...entry }))
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));

  return {
    rootThreadId: trace.rootThreadId,
    isActive: activeAgentCount > 0,
    truncated: trace.truncated,
    hasTruncatedItems: trace.threads.some((thread) => thread.itemsTruncated),
    timeBreakdown: {
      activeWallMs,
      totalSpanMs,
      idleGapMs,
      modelMs,
      toolsMs,
      waitingMs,
      delegatedMs,
      subagentWorkMs,
      parallelismRatio,
    },
    axis,
    counts: globalCounts,
    tokens: globalTokens,
    agents: visibleAgents,
    allAgentCount: allDraftNodes.length,
    activeAgentCount,
    failedAgentCount,
    files,
    actionInsights,
    commandInsights,
    mcpInsights,
    skillInsights,
    failedItems: [...failedItems].sort((left, right) => right.startMs - left.startMs),
  };
}
