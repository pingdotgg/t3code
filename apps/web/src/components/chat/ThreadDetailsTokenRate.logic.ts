import { keptProviderTurns } from "@t3tools/client-runtime/state/context-window";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export interface TokenRateReading {
  readonly tokensPerSecond: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number | null;
  readonly durationMs: number;
  readonly totalDurationMs: number | null;
  readonly streaming: boolean;
  readonly estimated: boolean;
}

export type TokenRateProjectionInput = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "providerTurns" | "runs" | "attempts" | "turnItems"
>;

const MIN_COMPLETED_DURATION_MS = 200;
const MIN_STREAMING_DURATION_MS = 250;
const REFERENCE_MAX_TOKENS_PER_SECOND = 150;

const TOOL_OR_WAIT_ITEM_TYPES = new Set<string>([
  "command_execution",
  "file_change",
  "file_search",
  "mcp_tool_call",
  "dynamic_tool_call",
  "collab_agent_tool_call",
  "web_search",
  "image_view",
  "subagent",
  "approval_request",
  "user_input_request",
]);

function isCjkOrFullwidthCode(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/** Lightweight CJK-aware token estimate used while streaming before a provider reports exact counts. */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  let cjkChars = 0;
  let otherChars = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (isCjkOrFullwidthCode(text.charCodeAt(index))) {
      cjkChars += 1;
    } else {
      otherChars += 1;
    }
  }
  return cjkChars * 0.85 + otherChars / 4;
}

/** Sums non-overlapping `[startMs, endMs]` intervals so parallel items are never double-counted. */
export function sumMergedIntervalsMs(intervals: ReadonlyArray<readonly [number, number]>): number {
  const valid = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .toSorted((left, right) => left[0] - right[0]);
  if (valid.length === 0) return 0;
  let total = 0;
  let [currentStart, currentEnd] = valid[0]!;
  for (let index = 1; index < valid.length; index += 1) {
    const [nextStart, nextEnd] = valid[index]!;
    if (nextStart <= currentEnd) {
      if (nextEnd > currentEnd) currentEnd = nextEnd;
    } else {
      total += currentEnd - currentStart;
      currentStart = nextStart;
      currentEnd = nextEnd;
    }
  }
  total += currentEnd - currentStart;
  return total;
}

function toEpochMs(value: DateTime.Utc | null | undefined): number | null {
  return value == null ? null : DateTime.toEpochMillis(value);
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function itemDurationInterval(item: {
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc;
}): readonly [number, number] | null {
  const start = toEpochMs(item.startedAt);
  if (start === null) return null;
  const end = toEpochMs(item.completedAt) ?? toEpochMs(item.updatedAt);
  if (end === null || end <= start) return null;
  return [start, end];
}

function deriveTurnTokenRate(
  turn: OrchestrationV2ProviderTurn,
  projection: TokenRateProjectionInput,
): TokenRateReading | null {
  if (turn.turnTokenUsage?.localCommand === true) return null;

  const attemptRunId =
    turn.runAttemptId === null
      ? null
      : (projection.attempts.find((attempt) => attempt.id === turn.runAttemptId)?.runId ?? null);

  let items = projection.turnItems.filter((item) => item.providerTurnId === turn.id);
  if (items.length === 0 && attemptRunId !== null) {
    items = projection.turnItems.filter(
      (item) => item.providerTurnId === null && item.runId === attemptRunId,
    );
  }

  let estimatedVisibleTokens = 0;
  let hasStreamingItem = false;
  let latestItemEndMs = 0;
  const generationIntervals: Array<readonly [number, number]> = [];
  const toolIntervals: Array<readonly [number, number]> = [];

  for (const item of items) {
    const interval = itemDurationInterval(item);
    if (interval !== null && interval[1] > latestItemEndMs) {
      latestItemEndMs = interval[1];
    }
    if (item.type === "assistant_message" || item.type === "reasoning") {
      if (item.streaming) hasStreamingItem = true;
      estimatedVisibleTokens += estimateTextTokens(item.text);
      if (interval !== null) generationIntervals.push(interval);
    } else if (item.type === "proposed_plan") {
      if (item.streaming) hasStreamingItem = true;
      estimatedVisibleTokens += estimateTextTokens(item.markdown);
      if (interval !== null) generationIntervals.push(interval);
    } else if (TOOL_OR_WAIT_ITEM_TYPES.has(item.type)) {
      if (interval !== null) toolIntervals.push(interval);
    }
  }

  const streaming = turn.status === "running" || hasStreamingItem;
  const reportedOutputTokens =
    turn.turnTokenUsage?.outputTokens ?? turn.tokenUsage?.outputTokens ?? null;
  const reasoningTokens =
    turn.turnTokenUsage?.reasoningTokens ?? turn.tokenUsage?.reasoningOutputTokens ?? null;

  let outputTokens: number;
  let estimated: boolean;
  if (streaming) {
    if (
      reportedOutputTokens !== null &&
      reportedOutputTokens > 0 &&
      reportedOutputTokens >= estimatedVisibleTokens
    ) {
      outputTokens = reportedOutputTokens;
      estimated = false;
    } else if (estimatedVisibleTokens >= 1) {
      outputTokens = Math.round(estimatedVisibleTokens);
      estimated = true;
    } else {
      return null;
    }
  } else if (reportedOutputTokens !== null && reportedOutputTokens > 0) {
    outputTokens = reportedOutputTokens;
    estimated = false;
  } else if (estimatedVisibleTokens >= 1) {
    outputTokens = Math.round(estimatedVisibleTokens);
    estimated = true;
  } else {
    return null;
  }

  const generationMs = sumMergedIntervalsMs(generationIntervals);
  const toolMs = sumMergedIntervalsMs(toolIntervals);
  const turnStartMs = toEpochMs(turn.startedAt);
  const turnCompletedMs = toEpochMs(turn.completedAt);
  const usageUpdatedMs = parseIsoMs(turn.tokenUsage?.updatedAt);

  let turnWallMs: number | null = null;
  if (turnStartMs !== null) {
    const candidateEndMs = turnCompletedMs ?? Math.max(latestItemEndMs, usageUpdatedMs ?? 0);
    if (candidateEndMs > turnStartMs) {
      turnWallMs = candidateEndMs - turnStartMs;
    }
  }

  const nonToolTurnMs = turnWallMs !== null ? Math.max(0, turnWallMs - toolMs) : 0;
  const minDurationMs = streaming ? MIN_STREAMING_DURATION_MS : MIN_COMPLETED_DURATION_MS;

  let durationMs: number;
  if (estimated) {
    durationMs = generationMs >= minDurationMs ? generationMs : nonToolTurnMs;
  } else if (
    generationMs >= minDurationMs &&
    estimatedVisibleTokens > 0 &&
    outputTokens <= Math.max(estimatedVisibleTokens * 2.5, 50)
  ) {
    // Visible streamed text covers the reported output, so item intervals reflect decode speed.
    durationMs = generationMs;
  } else {
    // Hidden reasoning or missing item timestamps: fall back to non-tool turn duration.
    durationMs = Math.max(generationMs, nonToolTurnMs);
  }

  if (durationMs < minDurationMs) return null;

  const tokensPerSecond = (outputTokens * 1000) / durationMs;
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return null;

  return {
    tokensPerSecond,
    outputTokens,
    reasoningTokens: reasoningTokens !== null && reasoningTokens > 0 ? reasoningTokens : null,
    durationMs,
    totalDurationMs: turnWallMs !== null && turnWallMs > durationMs + 500 ? turnWallMs : null,
    streaming,
    estimated,
  };
}

/** Derives live or last-turn token generation throughput for the thread's active provider. */
export function deriveThreadTokenRate(
  projection: TokenRateProjectionInput | null | undefined,
): TokenRateReading | null {
  if (projection == null) return null;
  const turns = keptProviderTurns(projection);
  if (turns.length === 0) return null;

  const activeProviderThreadId = projection.thread.activeProviderThreadId;
  const activeTurns =
    activeProviderThreadId === null
      ? turns
      : turns.filter((turn) => turn.providerThreadId === activeProviderThreadId);
  const candidates = activeTurns.length > 0 ? activeTurns : turns;

  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const reading = deriveTurnTokenRate(candidates[index]!, projection);
    if (reading !== null) return reading;
  }
  return null;
}

export function formatTokenRate(tokensPerSecond: number, estimated = false): string {
  const prefix = estimated ? "~" : "";
  const formatted =
    tokensPerSecond >= 100 ? Math.round(tokensPerSecond).toString() : tokensPerSecond.toFixed(1);
  return `${prefix}${formatted} tok/s`;
}

export function tokenRateBarPercent(tokensPerSecond: number): number {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return 0;
  return Math.max(
    5,
    Math.min(100, Math.round((tokensPerSecond / REFERENCE_MAX_TOKENS_PER_SECOND) * 100)),
  );
}

export function formatElapsedDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "0s";
  if (durationMs < 10_000) return `${(durationMs / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}
