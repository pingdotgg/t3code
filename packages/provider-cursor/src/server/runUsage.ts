import type { InteractionUpdate } from "@cursor/sdk";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

type CursorTokenUsage = NonNullable<Extract<InteractionUpdate, { type: "turn-ended" }>["usage"]>;

function addUsage(total: CursorTokenUsage | undefined, usage: CursorTokenUsage | undefined) {
  if (total === undefined || usage === undefined) return total ?? usage;
  return {
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
    ...(total.reasoningTokens === undefined && usage.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: (total.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0) }),
  };
}

/**
 * What Cursor billed a run's main agent. A turn-ended total covers only the request that ended
 * the turn, so calls from before a reconnect, and calls of a turn that never ended, are counted
 * one by one. The total wins for its own request because it also counts calls Cursor does not
 * report, such as an automatic compaction.
 */
export class CursorRunUsage {
  private settled: CursorTokenUsage | undefined;
  private open: CursorTokenUsage | undefined;

  modelCallCompleted(usage: CursorTokenUsage) {
    this.open = addUsage(this.open, usage);
  }

  /** Ends the open request: with its turn-ended total, or without one when the SDK reconnects. */
  requestEnded(usage?: CursorTokenUsage) {
    this.settled = addUsage(this.settled, usage ?? this.open);
    this.open = undefined;
  }

  toTurnTokenUsage(completed: boolean, hasSubagents: boolean): TurnTokenUsage | undefined {
    const usage = addUsage(this.settled, this.open);
    if (usage === undefined) return undefined;
    return {
      usageScope: "main_agent",
      usageStatus: completed ? "complete" : "partial",
      // Cursor's inputTokens already include cache reads and writes.
      inputTokens: usage.inputTokens,
      cachedInputTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheWriteTokens,
      outputTokens: usage.outputTokens,
      ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
      hasSubagents,
    };
  }
}
