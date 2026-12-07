import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestratorMcpDelegatedTaskUsage,
  UsageCostSource,
  UsageTokenTotals,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

interface TaskRecords {
  readonly runs: ReadonlyArray<{
    readonly id: OrchestrationV2Run["id"];
    readonly modelSelection: Pick<OrchestrationV2Run["modelSelection"], "model">;
  }>;
  readonly attempts: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "id" | "runId">>;
  readonly providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "turnTokenUsage" | "model">
  >;
}

interface TurnPrice {
  readonly costUsd: number;
  readonly costSource: UsageCostSource;
}

type PriceTurn = (input: {
  readonly model: string;
  readonly totals: UsageTokenTotals;
}) => Effect.Effect<TurnPrice>;

const unpriced: TurnPrice = { costUsd: 0, costSource: "unpriced" };

export function taskUsage(
  { runs, attempts, providerTurns }: TaskRecords,
  price?: PriceTurn,
): Effect.Effect<OrchestratorMcpDelegatedTaskUsage> {
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const runsByAttempt = new Map(
    attempts.map((attempt) => [attempt.id, runsById.get(attempt.runId)]),
  );
  const measured: Array<{
    readonly inputTokens: number;
    readonly models: ReadonlyArray<string>;
    readonly totals: UsageTokenTotals;
  }> = [];
  let complete = true;
  for (const turn of providerTurns) {
    const run = turn.runAttemptId === null ? undefined : runsByAttempt.get(turn.runAttemptId);
    if (run === undefined) continue;
    const usage = turn.turnTokenUsage;
    if (usage?.usageStatus !== "complete") complete = false;
    if (usage === undefined || usage.usageStatus === "unavailable") continue;
    const inputTokens = usage.inputTokens ?? 0;
    const cachedInputTokens = usage.cachedInputTokens ?? 0;
    const cacheCreationTokens = usage.cacheCreationTokens ?? 0;
    const models = usage.models?.length
      ? [...new Set(usage.models)]
      : [turn.model ?? run.modelSelection.model];
    measured.push({
      inputTokens,
      models,
      totals: {
        uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens - cacheCreationTokens),
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens: usage.outputTokens ?? 0,
        reasoningTokens: usage.reasoningTokens ?? 0,
      },
    });
  }

  return Effect.forEach(measured, ({ models, totals }) => {
    const model = models[0];
    // A turn that switched models has no per-model breakdown to price.
    return price !== undefined && models.length === 1 && model !== undefined
      ? price({ model, totals })
      : Effect.succeed(unpriced);
  }).pipe(
    Effect.map((prices) => {
      const models = new Set<string>();
      let inputTokens = 0;
      let cachedInputTokens = 0;
      let cacheCreationTokens = 0;
      let outputTokens = 0;
      let reasoningTokens = 0;
      for (const turn of measured) {
        inputTokens += turn.inputTokens;
        cachedInputTokens += turn.totals.cachedInputTokens;
        cacheCreationTokens += turn.totals.cacheCreationTokens;
        outputTokens += turn.totals.outputTokens;
        reasoningTokens += turn.totals.reasoningTokens;
        for (const model of turn.models) models.add(model);
      }
      const firstSource = prices[0]?.costSource;
      const costSource =
        firstSource === undefined || prices.some(({ costSource }) => costSource === "unpriced")
          ? "unpriced"
          : prices.every(({ costSource }) => costSource === firstSource)
            ? firstSource
            : "mixed";
      return {
        status: measured.length === 0 ? "unavailable" : complete ? "complete" : "partial",
        inputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
        costUsd:
          costSource === "unpriced" ? null : prices.reduce((sum, price) => sum + price.costUsd, 0),
        costSource,
        models: [...models],
        turns: measured.length,
      } satisfies OrchestratorMcpDelegatedTaskUsage;
    }),
  );
}
