import type { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

// Codex starts its own background compaction at 65% of its compaction point
// (model_async_compact_threshold_percent), so other harnesses start there too.
const BACKGROUND_COMPACTION_START_RATIO = 0.65;

/** What a background compaction was made from, kept to tell whether the session moved on since. */
export interface BackgroundCompactionSource {
  readonly appThreadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly sourceNativeThreadId: string;
  readonly modelSelection: ModelSelection;
  /** False for a harness that records a head after every turn, where a head is not a rewind. */
  readonly requiresUnpinnedHead: boolean;
  /** The session's context size when the copy was cut. */
  readonly usedTokensAtCut: number;
}

/** A prepare registered before it has read what it copies; any change to its thread drops it. */
export interface BackgroundCompactionStart {
  readonly appThreadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
}

export interface PreparedBackgroundCompaction extends BackgroundCompactionSource {
  readonly prepared: ProviderAdapter.ProviderAdapterPreparedCompaction;
}

/**
 * The session is close enough to the harness's own compaction point to prepare one beside it.
 * `sessionThreshold` is the point the session reports when its token usage does not.
 */
export function shouldPrepareBackgroundCompaction(
  usage: OrchestrationV2ProviderTurnTokenUsage | undefined,
  sessionThreshold?: number,
  retainedTokens = 0,
): boolean {
  const threshold = usage?.autoCompactThreshold ?? sessionThreshold;
  return (
    usage !== undefined &&
    threshold !== undefined &&
    usage.usedTokens - retainedTokens >=
      BACKGROUND_COMPACTION_START_RATIO * (threshold - retainedTokens)
  );
}

/** The domain event shows the session moved on from what the compaction was made from. */
export function invalidatesBackgroundCompaction(
  source: BackgroundCompactionSource | BackgroundCompactionStart,
  event: OrchestrationV2DomainEvent,
): boolean {
  const starting = !("sourceNativeThreadId" in source);
  switch (event.type) {
    case "provider-thread.updated":
      return (
        event.payload.id === source.providerThreadId &&
        (starting ||
          event.payload.providerSessionId !== source.providerSessionId ||
          event.payload.nativeThreadRef?.nativeId !== source.sourceNativeThreadId ||
          (source.requiresUnpinnedHead && event.payload.nativeConversationHeadRef !== null))
      );
    case "turn-item.updated":
      return (
        event.payload.type === "compaction" &&
        event.payload.providerThreadId === source.providerThreadId
      );
    case "run.created":
      return (
        event.threadId === source.appThreadId &&
        (starting ||
          event.payload.providerThreadId !== source.providerThreadId ||
          !modelSelectionsEqual(event.payload.modelSelection, source.modelSelection))
      );
    case "thread.model-selection-updated":
      return (
        event.threadId === source.appThreadId &&
        (starting || !modelSelectionsEqual(event.payload.modelSelection, source.modelSelection))
      );
    // A prepare runs on its session's process, and a copy applies only through that session.
    case "provider-session.detached":
      return (
        event.threadId === source.appThreadId &&
        (starting || event.payload.providerSessionId === source.providerSessionId)
      );
    case "provider-session.updated":
      return (
        event.threadId === source.appThreadId &&
        (starting || event.payload.id === source.providerSessionId) &&
        (event.payload.status === "stopped" || event.payload.status === "error")
      );
    // Stop/Force stop interrupt a run (may keep the session); rollback discards runs.
    case "run.updated":
      return (
        event.payload.providerThreadId === source.providerThreadId &&
        (event.payload.status === "interrupted" || event.payload.status === "rolled_back")
      );
    case "thread.archived":
    case "thread.deleted":
    case "thread.provider-switched":
      return event.threadId === source.appThreadId;
    default:
      return false;
  }
}

/** The run about to start may use the compaction: same native session, head and selection. */
export function backgroundCompactionMatches(
  source: BackgroundCompactionSource,
  current: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly run: Pick<OrchestrationV2Run, "providerInstanceId" | "modelSelection">;
  },
): boolean {
  return (
    current.providerThread.id === source.providerThreadId &&
    current.providerThread.providerSessionId === source.providerSessionId &&
    current.providerThread.nativeThreadRef?.nativeId === source.sourceNativeThreadId &&
    (!source.requiresUnpinnedHead || current.providerThread.nativeConversationHeadRef === null) &&
    current.run.providerInstanceId === source.providerInstanceId &&
    modelSelectionsEqual(current.run.modelSelection, source.modelSelection)
  );
}

/**
 * The last reported usage of each earlier run on the provider thread, oldest run first. Only runs
 * still in the history count, and none from before its latest compaction.
 */
export function providerThreadUsageByRun(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "providerTurns" | "turnItems"
  >,
  providerThreadId: ProviderThreadId,
  beforeRunOrdinal: number,
): ReadonlyArray<OrchestrationV2ProviderTurnTokenUsage> {
  const ordinalOf = new Map(
    projection.runs.flatMap((run) =>
      run.status === "rolled_back" ? [] : [[run.id, run.ordinal] as const],
    ),
  );
  const compactedAt = Math.max(
    -Infinity,
    ...projection.turnItems.flatMap((item) => {
      const ordinal = item.runId === null ? undefined : ordinalOf.get(item.runId);
      return item.type === "compaction" &&
        item.status === "completed" &&
        item.providerThreadId === providerThreadId &&
        ordinal !== undefined &&
        ordinal < beforeRunOrdinal
        ? [ordinal]
        : [];
    }),
  );
  const runOrdinalByAttempt = new Map(
    projection.attempts.flatMap((attempt) => {
      const ordinal = ordinalOf.get(attempt.runId);
      return ordinal === undefined || ordinal >= beforeRunOrdinal || ordinal < compactedAt
        ? []
        : [[attempt.id, ordinal] as const];
    }),
  );
  const latestByRun = new Map<number, OrchestrationV2ProviderTurnTokenUsage>();
  for (const turn of projection.providerTurns) {
    const ordinal =
      turn.runAttemptId === null ? undefined : runOrdinalByAttempt.get(turn.runAttemptId);
    if (turn.providerThreadId !== providerThreadId || ordinal === undefined) continue;
    const usage = turn.tokenUsage;
    const current = latestByRun.get(ordinal);
    if (
      usage !== undefined &&
      (current === undefined || Date.parse(usage.updatedAt) >= Date.parse(current.updatedAt))
    ) {
      latestByRun.set(ordinal, usage);
    }
  }
  return [...latestByRun.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([, usage]) => usage);
}

export function backgroundCompactionTokenCounts(
  compaction: PreparedBackgroundCompaction,
  latest: OrchestrationV2ProviderTurnTokenUsage | undefined,
) {
  const { afterTokenCount, tokensAtCut } = compaction.prepared;
  if (afterTokenCount === undefined || latest === undefined) return undefined;
  // Usage when the copy was started can be past a cut placed behind work still in flight.
  const tailTokens = Math.max(0, latest.usedTokens - (tokensAtCut ?? compaction.usedTokensAtCut));
  return { beforeTokenCount: latest.usedTokens, afterTokenCount: afterTokenCount + tailTokens };
}

/**
 * Why the starting run switches to the copy, `does_not_fit` once it never can, or null for later.
 * A bare /compact takes it and other slash commands never do. A normal run switches if another
 * turn as large as the largest increase since compaction would reach the threshold.
 * The copy plus the tail must stay below a known threshold.
 */
export function backgroundCompactionApplyReason(input: {
  readonly compaction: PreparedBackgroundCompaction;
  /** `other_slash` is a native command other than a bare /compact, such as `/compact <focus>`. */
  readonly message: "compaction" | "other_slash" | "normal";
  readonly usageByRun: ReadonlyArray<OrchestrationV2ProviderTurnTokenUsage>;
  readonly sessionThreshold?: number | undefined;
}): "compaction_command" | "compaction_due" | "does_not_fit" | null {
  if (input.message === "other_slash") return null;
  const latest = input.usageByRun.at(-1);
  const threshold = latest?.autoCompactThreshold ?? input.sessionThreshold;
  if (input.compaction.prepared.afterTokenCount !== undefined) {
    const counts = backgroundCompactionTokenCounts(input.compaction, latest);
    if (counts === undefined || threshold === undefined) return null;
    if (counts.afterTokenCount >= threshold) return "does_not_fit";
  }
  if (input.message === "compaction") return "compaction_command";
  if (latest === undefined || threshold === undefined) return null;
  // A short follow-up can hide the cost of the next tool-heavy turn.
  const remaining = threshold - latest.usedTokens;
  for (let i = input.usageByRun.length - 1; i > 0; i--) {
    const growth = input.usageByRun[i]!.usedTokens - input.usageByRun[i - 1]!.usedTokens;
    if (Math.max(0, growth) >= remaining) return "compaction_due";
  }
  return null;
}
