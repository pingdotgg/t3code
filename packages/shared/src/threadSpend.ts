import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts";

/** Lifetime token and cost totals for a thread, summed over every kept provider turn. */
export interface ThreadTotals {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly turns: number;
  /** Tokens per model, so cost can be priced model by model. */
  readonly byModel: ReadonlyMap<string, ModelTokens>;
  /** True when some turns reported no usage, so the totals undercount. */
  readonly partial: boolean;
  /** Input/output counted from subagents and compaction, already included in the totals above. */
  readonly otherInputTokens: number;
  readonly otherOutputTokens: number;
  /** When the provider's prompt cache stops serving this thread, from the newest report. */
  readonly cacheExpiresAt: number | null;
}

export interface ModelTokens {
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
}

type TurnLike = Pick<
  OrchestrationV2ProviderTurn,
  "turnTokenUsage" | "model" | "tokenUsage" | "status"
>;

type TurnUsage = NonNullable<TurnLike["turnTokenUsage"]>;

/**
 * Subagent and compaction input is mostly cache traffic. Turns recorded before the provider
 * reported that split borrow the main agent's cache mix, so they are not priced as fresh input.
 */
function otherCacheSplit(
  usage: TurnUsage,
  other: NonNullable<TurnUsage["otherUsage"]>,
): { cached: number; created: number } {
  if (other.cachedInputTokens !== undefined || other.cacheCreationTokens !== undefined) {
    return { cached: other.cachedInputTokens ?? 0, created: other.cacheCreationTokens ?? 0 };
  }
  const mainInput = usage.inputTokens ?? 0;
  if (mainInput <= 0) return { cached: 0, created: 0 };
  const cached = Math.round(other.inputTokens * ((usage.cachedInputTokens ?? 0) / mainInput));
  const created = Math.round(other.inputTokens * ((usage.cacheCreationTokens ?? 0) / mainInput));
  return { cached, created: Math.min(created, other.inputTokens - cached) };
}

// turnTokenUsage input counts include cache reads and writes, so uncached input is derived.
export function sumThreadTotals(turns: ReadonlyArray<TurnLike>, fallbackModel: string | null) {
  const byModel = new Map<string, ModelTokens>();
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let counted = 0;
  let partial = false;
  let otherInputTokens = 0;
  let otherOutputTokens = 0;
  let cacheExpiresAt: number | null = null;
  let cacheReportedAt = -1;
  for (const turn of turns) {
    const live = turn.tokenUsage;
    if (live?.promptCacheExpiresAt !== undefined) {
      const reportedAt = Date.parse(live.updatedAt);
      const expires = Date.parse(live.promptCacheExpiresAt);
      if (Number.isFinite(expires) && reportedAt >= cacheReportedAt) {
        cacheReportedAt = reportedAt;
        cacheExpiresAt = expires;
      }
    }
    const usage = turn.turnTokenUsage;
    // A live snapshot is counted by `addLiveTurns`, and an in-flight turn has nothing to report yet.
    if (usage === undefined) {
      if (live === undefined && turn.status !== "pending" && turn.status !== "running") {
        partial = true;
      }
      continue;
    }
    if (usage.localCommand === true) continue;
    if (usage.usageStatus === "unavailable") {
      partial = true;
      continue;
    }
    if (usage.usageStatus === "partial") partial = true;
    const other = usage.otherUsage;
    const otherCache = other === undefined ? null : otherCacheSplit(usage, other);
    otherInputTokens += other?.inputTokens ?? 0;
    otherOutputTokens += other?.outputTokens ?? 0;
    const input = (usage.inputTokens ?? 0) + (other?.inputTokens ?? 0);
    const output = (usage.outputTokens ?? 0) + (other?.outputTokens ?? 0);
    const cached = (usage.cachedInputTokens ?? 0) + (otherCache?.cached ?? 0);
    const created = (usage.cacheCreationTokens ?? 0) + (otherCache?.created ?? 0);
    inputTokens += input;
    cachedInputTokens += cached;
    cacheCreationTokens += created;
    outputTokens += output;
    counted += 1;
    const model = turn.model ?? usage.models?.[0] ?? fallbackModel ?? "unknown";
    const entry = byModel.get(model) ?? {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
    };
    entry.inputTokens += input;
    entry.cachedInputTokens += cached;
    entry.cacheCreationTokens += created;
    entry.outputTokens += output;
    byModel.set(model, entry);
  }
  return {
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    turns: counted,
    byModel,
    partial,
    otherInputTokens,
    otherOutputTokens,
    cacheExpiresAt,
  } satisfies ThreadTotals;
}

/** Token counts for work a turn has not finished reporting yet. */
export interface LiveTokens {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}

export interface LiveTurn {
  readonly id: string;
  readonly model: string | null;
  readonly usage: LiveTokens & { readonly updatedAt: string };
}

/** Turns with a live usage snapshot but no final totals: running, interrupted or cancelled. */
export function liveTurnsOf(
  turns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "id" | "model" | "tokenUsage" | "turnTokenUsage">
  >,
): LiveTurn[] {
  return turns.flatMap((turn) => {
    const usage = turn.tokenUsage;
    if (turn.turnTokenUsage !== undefined || usage === undefined) return [];
    return [
      {
        id: turn.id,
        model: turn.model ?? null,
        usage: {
          inputTokens: usage.inputTokens ?? 0,
          cachedInputTokens: usage.cachedInputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          updatedAt: usage.updatedAt,
        },
      },
    ];
  });
}

/**
 * Adds in-flight turns to settled totals. A live snapshot describes only the latest model request,
 * so `estimates` carries the sum over the requests seen so far; without one, the snapshot alone is
 * the lower bound.
 */
export function addLiveTurns(
  totals: ThreadTotals,
  live: ReadonlyArray<LiveTurn>,
  estimates: ReadonlyMap<string, LiveTokens>,
  fallbackModel: string | null,
): ThreadTotals {
  if (live.length === 0) return totals;
  const byModel = new Map<string, ModelTokens>();
  for (const [model, tokens] of totals.byModel) byModel.set(model, { ...tokens });
  let inputTokens = totals.inputTokens;
  let cachedInputTokens = totals.cachedInputTokens;
  let outputTokens = totals.outputTokens;
  for (const turn of live) {
    const tokens = estimates.get(turn.id) ?? turn.usage;
    inputTokens += tokens.inputTokens;
    cachedInputTokens += tokens.cachedInputTokens;
    outputTokens += tokens.outputTokens;
    const model = turn.model ?? fallbackModel ?? "unknown";
    const entry = byModel.get(model) ?? {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
    };
    entry.inputTokens += tokens.inputTokens;
    entry.cachedInputTokens += tokens.cachedInputTokens;
    entry.outputTokens += tokens.outputTokens;
    byModel.set(model, entry);
  }
  return {
    ...totals,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    turns: totals.turns + live.length,
    byModel,
  };
}
