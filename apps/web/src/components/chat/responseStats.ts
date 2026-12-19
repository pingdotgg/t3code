import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { MessageId, OrchestrationV2ProviderTurn } from "@t3tools/contracts";
import { DateTime } from "effect";

export interface ResponseStats {
  /** Input tokens include cache reads and writes, as the provider reports them. */
  readonly inputTokens: number | null;
  readonly uncachedInputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly usageComplete: boolean;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
  readonly durationMs: number | null;
  /** When the prompt that triggered this response was sent. */
  readonly promptAtMs: number | null;
  /** `nowMs` minus `promptAtMs`; the live "since your last prompt" reading. */
  readonly sincePromptMs: number | null;
  /** When the previous assistant response finished, null for the first response. */
  readonly previousResponseAtMs: number | null;
  /** This response's start minus `previousResponseAtMs`. */
  readonly gapAfterPreviousMs: number | null;
}

/** Projection timestamps are Effect `Utc`; the message passed in carries plain ISO strings. */
function parseMs(value: DateTime.Utc | string | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return DateTime.toEpochMillis(value);
}

function latestTurnForRun(
  projection: ThreadStructure,
  runId: string | null,
): OrchestrationV2ProviderTurn | undefined {
  if (runId === null) return undefined;
  let turn: OrchestrationV2ProviderTurn | undefined;
  for (const attempt of projection.attempts) {
    if (attempt.runId !== runId) continue;
    for (const candidate of projection.providerTurns) {
      if (candidate.runAttemptId !== attempt.id) continue;
      if (turn === undefined || candidate.ordinal > turn.ordinal) turn = candidate;
    }
  }
  return turn;
}

function promptAtMsForRun(projection: ThreadStructure, runId: string | null): number | null {
  if (runId !== null) {
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (run !== undefined) {
      const prompt = projection.messages.find((message) => message.id === run.userMessageId);
      const at = parseMs(prompt?.createdAt);
      if (at !== null) return at;
    }
  }
  return null;
}

/**
 * Per-response usage and timing for one assistant message, from the data the thread projection
 * already carries. Null fields mean the provider did not report them, not zero.
 */
export function resolveResponseStats(
  projection: ThreadStructure,
  message: {
    readonly id: MessageId;
    readonly runId: string | null;
    readonly createdAt: string;
    readonly updatedAt: string;
  },
  nowMs: number,
): ResponseStats | null {
  const turn = latestTurnForRun(projection, message.runId);
  const run =
    message.runId === null
      ? undefined
      : projection.runs.find((candidate) => candidate.id === message.runId);
  const usage = turn?.turnTokenUsage;

  const startedAtMs =
    parseMs(turn?.startedAt) ?? parseMs(run?.startedAt) ?? parseMs(run?.requestedAt);
  const completedAtMs =
    parseMs(turn?.completedAt) ?? parseMs(run?.completedAt) ?? parseMs(message.updatedAt);
  const durationMs =
    startedAtMs !== null && completedAtMs !== null && completedAtMs >= startedAtMs
      ? completedAtMs - startedAtMs
      : null;

  const inputTokens = usage?.inputTokens ?? null;
  const cachedInputTokens = usage?.cachedInputTokens ?? null;
  const cacheCreationTokens = usage?.cacheCreationTokens ?? null;
  const outputTokens = usage?.outputTokens ?? null;
  const reasoningTokens = usage?.reasoningTokens ?? null;
  const uncachedInputTokens =
    inputTokens === null
      ? null
      : Math.max(0, inputTokens - (cachedInputTokens ?? 0) - (cacheCreationTokens ?? 0));

  const promptAtMs = promptAtMsForRun(projection, message.runId);

  // The most recent finished response before this one started, across the whole conversation.
  const boundaryMs = startedAtMs ?? parseMs(message.createdAt);
  let previousResponseAtMs: number | null = null;
  if (boundaryMs !== null) {
    for (const candidate of projection.messages) {
      if (candidate.role !== "assistant" || candidate.id === message.id) continue;
      const at = parseMs(candidate.updatedAt);
      if (at === null || at > boundaryMs) continue;
      if (previousResponseAtMs === null || at > previousResponseAtMs) previousResponseAtMs = at;
    }
  }

  const stats: ResponseStats = {
    inputTokens,
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    usageComplete: usage?.usageStatus === "complete",
    startedAtMs,
    completedAtMs,
    durationMs,
    promptAtMs,
    sincePromptMs: promptAtMs === null ? null : Math.max(0, nowMs - promptAtMs),
    previousResponseAtMs,
    gapAfterPreviousMs:
      previousResponseAtMs === null || startedAtMs === null
        ? null
        : Math.max(0, startedAtMs - previousResponseAtMs),
  };
  const hasTokens = inputTokens !== null || outputTokens !== null || cachedInputTokens !== null;
  if (!hasTokens && stats.durationMs === null && stats.sincePromptMs === null) return null;
  return stats;
}
