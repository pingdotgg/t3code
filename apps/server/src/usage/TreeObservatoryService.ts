import {
  type DerivedRunOutcome,
  ThreadId,
  TurnTokenUsage,
  type TreeChildUsage,
  type TreeTokenBreakdown,
  type TreeUsageSummary,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { turnTokenCounts } from "./turnTokenCounts.ts";
import { lookupRate, parseRateTable, priceUsage, type RateTable } from "./usagePricing.ts";

export class TreeObservatoryError extends Schema.TaggedError<TreeObservatoryError>()(
  "TreeObservatoryError",
  {
    operation: Schema.String,
    rootThreadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Tree observatory ${this.operation} failed for thread ${this.rootThreadId}.`;
  }
}

interface ThreadRow {
  readonly thread_id: string;
  readonly default_provider: string;
  readonly provider_instance_id: string | null;
  readonly payload_json: string;
}

interface ProviderThreadRow {
  readonly provider_thread_id: string;
  readonly thread_id: string | null;
  readonly payload_json: string;
}

interface ProviderTurnRow {
  readonly provider_turn_id: string;
  readonly thread_id: string;
  readonly provider_thread_id: string;
  readonly payload_json: string;
}

interface RunRow {
  readonly run_id: string;
  readonly thread_id: string;
  readonly status: string;
  readonly payload_json: string;
}

interface ErrorTurnItemRow {
  readonly run_id: string | null;
  readonly failure_class: string | null;
}

interface RestartContinuationRow {
  readonly continued_run_id: string | null;
}

interface MutableTokenBreakdown {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  reportedCostUsd: number;
  completeTurns: number;
  partialTurns: number;
  unmeteredTurns: number;
  subscriptionZeroCostTurns: number;
}

const makeRateEntry = (
  inputPerMillion: number,
  outputPerMillion: number,
  cacheReadPerMillion: number,
  cacheWritePerMillion = inputPerMillion,
) => ({
  input_cost_per_token: inputPerMillion / 1_000_000,
  output_cost_per_token: outputPerMillion / 1_000_000,
  cache_read_input_token_cost: cacheReadPerMillion / 1_000_000,
  cache_creation_input_token_cost: cacheWritePerMillion / 1_000_000,
});

// Fallback pricing used when SQLite rollup runs without a live LiteLLM rate table fetch.
const FALLBACK_RATE_TABLE: RateTable = parseRateTable({
  "claude-fable-5-2": makeRateEntry(8, 40, 0.2, 10),
  "claude-fable-5-1": makeRateEntry(10, 50, 0.25, 12.5),
  "claude-fable-5": makeRateEntry(10, 50, 1, 12.5),
  "claude-opus-5-6": makeRateEntry(4, 20, 0.2, 5),
  "claude-opus-5-5": makeRateEntry(4, 20, 0.2, 5),
  "claude-opus-5": makeRateEntry(5, 25, 0.5, 6.25),
  "claude-opus-4-8": makeRateEntry(5, 25, 0.5, 6.25),
  "claude-opus-4-7": makeRateEntry(5, 25, 0.5, 6.25),
  "claude-opus-4-6": makeRateEntry(5, 25, 0.5, 6.25),
  "claude-opus-4-5": makeRateEntry(5, 25, 0.5, 6.25),
  "claude-sonnet-5-6": makeRateEntry(2, 10, 0.1, 2.5),
  "claude-sonnet-5-5": makeRateEntry(2, 10, 0.1, 2.5),
  "claude-sonnet-5": makeRateEntry(2, 10, 0.2, 2.5),
  "claude-sonnet-4-6": makeRateEntry(3, 15, 0.3, 3.75),
  "claude-sonnet-4-5": makeRateEntry(3, 15, 0.3, 3.75),
  "claude-3-5-sonnet": makeRateEntry(3, 15, 0.3, 3.75),
  // A turn's total does not say how long each prompt was, so this is the rate up to 100,000 tokens.
  "claude-haiku-5-5": makeRateEntry(0.1, 0.5, 0.01, 0.125),
  "claude-haiku-4-5": makeRateEntry(1, 5, 0.1, 1.25),
  "claude-3-5-haiku": makeRateEntry(0.8, 4, 0.08, 1),
  "gpt-5": makeRateEntry(1.25, 10, 0.125, 1.25),
  "gpt-5.4": makeRateEntry(2.5, 15, 0.25, 2.5),
  "gpt-5.6-sol": makeRateEntry(2.5, 15, 0.25, 2.5),
  "gpt-4o": makeRateEntry(2.5, 10, 1.25, 2.5),
  "gpt-4o-mini": makeRateEntry(0.15, 0.6, 0.075, 0.15),
  o3: makeRateEntry(2, 8, 0.5, 2),
  "o4-mini": makeRateEntry(1.1, 4.4, 0.275, 1.1),
  "gemini-2.5-pro": makeRateEntry(1.25, 10, 0.31, 1.25),
  "gemini-2.5-flash": makeRateEntry(0.15, 0.6, 0.0375, 0.15),
});

const emptyMutableBreakdown = (): MutableTokenBreakdown => ({
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  estimatedCostUsd: 0,
  reportedCostUsd: 0,
  completeTurns: 0,
  partialTurns: 0,
  unmeteredTurns: 0,
  subscriptionZeroCostTurns: 0,
});

const toTokenBreakdown = (source: MutableTokenBreakdown): TreeTokenBreakdown => ({
  uncachedInputTokens: source.uncachedInputTokens,
  cachedInputTokens: source.cachedInputTokens,
  cacheCreationTokens: source.cacheCreationTokens,
  outputTokens: source.outputTokens,
  reasoningTokens: source.reasoningTokens,
  totalTokens: source.totalTokens,
  estimatedCostUsd: source.estimatedCostUsd,
  reportedCostUsd: source.reportedCostUsd,
  completeTurns: source.completeTurns,
  partialTurns: source.partialTurns,
  unmeteredTurns: source.unmeteredTurns,
  subscriptionZeroCostTurns: source.subscriptionZeroCostTurns,
});

const addBreakdown = (target: MutableTokenBreakdown, delta: MutableTokenBreakdown): void => {
  target.uncachedInputTokens += delta.uncachedInputTokens;
  target.cachedInputTokens += delta.cachedInputTokens;
  target.cacheCreationTokens += delta.cacheCreationTokens;
  target.outputTokens += delta.outputTokens;
  target.reasoningTokens += delta.reasoningTokens;
  target.totalTokens += delta.totalTokens;
  target.estimatedCostUsd += delta.estimatedCostUsd;
  target.reportedCostUsd += delta.reportedCostUsd;
  target.completeTurns += delta.completeTurns;
  target.partialTurns += delta.partialTurns;
  target.unmeteredTurns += delta.unmeteredTurns;
  target.subscriptionZeroCostTurns += delta.subscriptionZeroCostTurns;
};

const parseJsonObject = (raw: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const decodeTurnUsage = Schema.decodeUnknownOption(TurnTokenUsage);

const asNonNegNumber = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

const asNonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const readUsdCost = (record: Record<string, unknown> | null): number => {
  if (record === null) return 0;
  const direct = asNonNegNumber(record["reportedCostUsd"] ?? record["costUsd"]);
  if (direct > 0) return direct;
  const cost = asRecord(record["cost"]);
  if (cost === null) return 0;
  const currency = asNonEmptyString(cost["currency"]);
  if (currency !== null && currency.toUpperCase() !== "USD") return 0;
  return asNonNegNumber(cost["amount"]);
};

const resolveRateModel = (table: RateTable, rawModel: string | null): string | null => {
  if (rawModel === null) return null;
  if (lookupRate(table, rawModel) !== null) return rawModel;
  const strippedDate = rawModel.replace(/-\d{8}$/, "");
  if (strippedDate !== rawModel && lookupRate(table, strippedDate) !== null) {
    return strippedDate;
  }
  return null;
};

const estimateTurnCostUsd = (input: {
  readonly model: string | null;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly reportedCostUsd: number;
}): number => {
  if (input.reportedCostUsd > 0) {
    return input.reportedCostUsd;
  }
  const rateModel = resolveRateModel(FALLBACK_RATE_TABLE, input.model);
  if (rateModel !== null) {
    const priced = priceUsage(FALLBACK_RATE_TABLE, {
      model: rateModel,
      totals: {
        uncachedInputTokens: input.uncachedInputTokens,
        cachedInputTokens: input.cachedInputTokens,
        cacheCreationTokens: input.cacheCreationTokens,
        outputTokens: input.outputTokens,
        reasoningTokens: input.reasoningTokens,
      },
      speed: "standard",
      reportedCostUsd: null,
    });
    if (priced.costSource === "modelPriced") {
      return priced.costUsd;
    }
  }
  return 0;
};

const normalizeFailureOutcome = (failureClass: string | null): DerivedRunOutcome => {
  switch (failureClass) {
    case "usage_limit":
      return "usage_limit";
    case "transport_error":
      return "transport_error";
    case "provider_error":
    default:
      return "provider_error";
  }
};

const deriveRunOutcome = (input: {
  readonly runId: string;
  readonly status: string;
  readonly startedAt: string | null;
  readonly failureClass: string | null;
  readonly restartedRunIds: ReadonlySet<string>;
}): DerivedRunOutcome => {
  if (input.status === "completed") return "completed";
  if (input.status === "failed") return normalizeFailureOutcome(input.failureClass);
  if (input.status === "cancelled") {
    if (input.restartedRunIds.has(input.runId)) return "restart_interrupted";
    if (input.startedAt === null) return "never_started_cancelled";
    return "user_cancelled";
  }
  if (input.status === "interrupted") return "user_interrupted";
  return "in_progress";
};

const incrementOutcome = (target: Record<string, number>, outcome: DerivedRunOutcome): void => {
  target[outcome] = (target[outcome] ?? 0) + 1;
};

export class TreeObservatoryService extends Context.Service<
  TreeObservatoryService,
  {
    readonly getTreeSummary: (
      rootThreadId: ThreadId,
    ) => Effect.Effect<TreeUsageSummary, TreeObservatoryError>;
  }
>()("t3/usage/TreeObservatoryService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const getTreeSummary = Effect.fn("TreeObservatoryService.getTreeSummary")(function* (
    rootThreadId: ThreadId,
  ) {
    const mapSqlError = (operation: string) => (cause: unknown) =>
      new TreeObservatoryError({ operation, rootThreadId, cause });

    const threadRows = yield* sql<ThreadRow>`
      SELECT
        thread_id,
        default_provider,
        provider_instance_id,
        payload_json
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${rootThreadId}
         OR (
           json_valid(payload_json)
           AND json_extract(payload_json, '$.lineage.rootThreadId') = ${rootThreadId}
         )
      ORDER BY
        CASE WHEN thread_id = ${rootThreadId} THEN 0 ELSE 1 END ASC,
        created_at ASC,
        thread_id ASC
    `.pipe(Effect.mapError(mapSqlError("query_threads")));

    if (threadRows.length === 0) {
      return {
        rootThreadId,
        threadCount: 0,
        subagentCount: 0,
        totals: toTokenBreakdown(emptyMutableBreakdown()),
        subagentTotals: toTokenBreakdown(emptyMutableBreakdown()),
        outcomes: {},
        children: [],
      } satisfies TreeUsageSummary;
    }

    const threadIds = threadRows.map((row) => row.thread_id);

    const [providerThreadRows, providerTurnRows, runRows] = yield* Effect.all([
      sql<ProviderThreadRow>`
        SELECT provider_thread_id, thread_id, payload_json
        FROM orchestration_v2_projection_provider_threads
        WHERE thread_id IN ${sql.in(threadIds)}
      `.pipe(Effect.mapError(mapSqlError("query_provider_threads"))),
      sql<ProviderTurnRow>`
        SELECT provider_turn_id, thread_id, provider_thread_id, payload_json
        FROM orchestration_v2_projection_provider_turns
        WHERE thread_id IN ${sql.in(threadIds)}
      `.pipe(Effect.mapError(mapSqlError("query_provider_turns"))),
      sql<RunRow>`
        SELECT run_id, thread_id, status, payload_json
        FROM orchestration_v2_projection_runs
        WHERE thread_id IN ${sql.in(threadIds)}
      `.pipe(Effect.mapError(mapSqlError("query_runs"))),
    ]);

    const runIds = runRows.map((row) => row.run_id);
    const failedRunIds = runRows.filter((row) => row.status === "failed").map((row) => row.run_id);

    const [errorItemRows, restartContinuationRows] = yield* Effect.all([
      failedRunIds.length === 0
        ? Effect.succeed([] as ReadonlyArray<ErrorTurnItemRow>)
        : sql<ErrorTurnItemRow>`
            SELECT
              run_id,
              CASE
                WHEN json_valid(payload_json)
                THEN json_extract(payload_json, '$.failure.class')
                ELSE NULL
              END AS failure_class
            FROM orchestration_v2_projection_turn_items
            WHERE run_id IN ${sql.in(failedRunIds)}
              AND type = 'error'
            ORDER BY ordinal DESC
          `.pipe(Effect.mapError(mapSqlError("query_error_items"))),
      runIds.length === 0
        ? Effect.succeed([] as ReadonlyArray<RestartContinuationRow>)
        : sql<RestartContinuationRow>`
            SELECT DISTINCT
              json_extract(payload_json, '$.restartContinuationOfRunId') AS continued_run_id
            FROM orchestration_v2_projection_runs
            WHERE json_valid(payload_json)
              AND json_extract(payload_json, '$.restartContinuationOfRunId') IN ${sql.in(runIds)}
          `.pipe(Effect.mapError(mapSqlError("query_restart_continuations"))),
    ]);

    const failureClassByRunId = new Map<string, string | null>();
    for (const row of errorItemRows) {
      if (row.run_id !== null && !failureClassByRunId.has(row.run_id)) {
        failureClassByRunId.set(row.run_id, row.failure_class);
      }
    }

    const restartedRunIds = new Set<string>();
    for (const row of restartContinuationRows) {
      if (row.continued_run_id !== null) {
        restartedRunIds.add(row.continued_run_id);
      }
    }

    const providerThreadModelById = new Map<string, string>();
    const providerThreadContextCostByThreadId = new Map<string, number>();
    for (const row of providerThreadRows) {
      const payload = parseJsonObject(row.payload_json);
      const nativeMetadata = asRecord(payload["nativeMetadata"]);
      const modelSelection = asRecord(nativeMetadata?.["modelSelection"]);
      const model = asNonEmptyString(modelSelection?.["model"]);
      if (model !== null) {
        providerThreadModelById.set(row.provider_thread_id, model);
      }
      if (row.thread_id !== null) {
        const contextUsage = asRecord(payload["contextUsage"]);
        const contextCost = readUsdCost(contextUsage);
        if (contextCost > 0) {
          providerThreadContextCostByThreadId.set(
            row.thread_id,
            (providerThreadContextCostByThreadId.get(row.thread_id) ?? 0) + contextCost,
          );
        }
      }
    }

    const threadMetaById = new Map<
      string,
      {
        readonly threadId: ThreadId;
        readonly parentThreadId: ThreadId | null;
        readonly relationshipToParent: string | null;
        readonly providerInstanceId: string;
        readonly defaultModel: string | null;
      }
    >();
    const tokensByThreadId = new Map<string, MutableTokenBreakdown>();
    const outcomesByThreadId = new Map<string, Record<string, number>>();

    for (const row of threadRows) {
      const payload = parseJsonObject(row.payload_json);
      const lineage = asRecord(payload["lineage"]);
      const rawParentId = asNonEmptyString(lineage?.["parentThreadId"]);
      const relationshipToParent = asNonEmptyString(lineage?.["relationshipToParent"]);
      const modelSelection = asRecord(payload["modelSelection"]);
      const providerInstanceId =
        asNonEmptyString(row.provider_instance_id) ??
        asNonEmptyString(payload["providerInstanceId"]) ??
        row.default_provider;

      threadMetaById.set(row.thread_id, {
        threadId: ThreadId.make(row.thread_id),
        parentThreadId: rawParentId === null ? null : ThreadId.make(rawParentId),
        relationshipToParent,
        providerInstanceId,
        defaultModel: asNonEmptyString(modelSelection?.["model"]),
      });
      tokensByThreadId.set(row.thread_id, emptyMutableBreakdown());
      outcomesByThreadId.set(row.thread_id, {});
    }

    for (const row of providerTurnRows) {
      const breakdown = tokensByThreadId.get(row.thread_id);
      const threadMeta = threadMetaById.get(row.thread_id);
      if (breakdown === undefined || threadMeta === undefined) continue;

      const payload = parseJsonObject(row.payload_json);
      const turnTokenUsage = asRecord(payload["turnTokenUsage"]);
      const legacyUsage = asRecord(payload["tokenUsage"]);
      const usage = Option.getOrUndefined(decodeTurnUsage(turnTokenUsage));
      if (usage?.localCommand) continue;
      if (!usage || usage.usageStatus === "unavailable") breakdown.unmeteredTurns++;
      else if (usage.usageStatus === "partial") breakdown.partialTurns++;
      else breakdown.completeTurns++;
      const {
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
        totalTokens,
      } = turnTokenCounts(usage);

      const reportedCostUsd =
        readUsdCost(payload) || readUsdCost(turnTokenUsage) || readUsdCost(legacyUsage);

      const modelsList = Array.isArray(turnTokenUsage?.["models"])
        ? (turnTokenUsage["models"] as ReadonlyArray<unknown>)
        : [];
      const model =
        asNonEmptyString(payload["model"]) ??
        asNonEmptyString(modelsList[0]) ??
        providerThreadModelById.get(row.provider_thread_id) ??
        threadMeta.defaultModel;

      const estimatedCostUsd = estimateTurnCostUsd({
        model,
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
        totalTokens,
        reportedCostUsd,
      });

      breakdown.uncachedInputTokens += uncachedInputTokens;
      breakdown.cachedInputTokens += cachedInputTokens;
      breakdown.cacheCreationTokens += cacheCreationTokens;
      breakdown.outputTokens += outputTokens;
      breakdown.reasoningTokens += reasoningTokens;
      breakdown.totalTokens += totalTokens;
      breakdown.reportedCostUsd += reportedCostUsd;
      breakdown.estimatedCostUsd += estimatedCostUsd;
      if (totalTokens > 0 && reportedCostUsd === 0) {
        breakdown.subscriptionZeroCostTurns += 1;
      }
    }

    // Fold provider-thread reported context cost when individual turns did not report costs.
    for (const [threadId, contextCostUsd] of providerThreadContextCostByThreadId) {
      const breakdown = tokensByThreadId.get(threadId);
      if (breakdown === undefined || breakdown.reportedCostUsd > 0) continue;
      breakdown.reportedCostUsd += contextCostUsd;
      if (breakdown.estimatedCostUsd === 0) {
        breakdown.estimatedCostUsd += contextCostUsd;
      }
    }

    const treeOutcomes: Record<string, number> = {};
    for (const row of runRows) {
      const threadOutcomes = outcomesByThreadId.get(row.thread_id);
      if (threadOutcomes === undefined) continue;
      const payload = parseJsonObject(row.payload_json);
      const startedAt = asNonEmptyString(payload["startedAt"]);
      const outcome = deriveRunOutcome({
        runId: row.run_id,
        status: row.status,
        startedAt,
        failureClass: failureClassByRunId.get(row.run_id) ?? null,
        restartedRunIds,
      });
      incrementOutcome(threadOutcomes, outcome);
      incrementOutcome(treeOutcomes, outcome);
    }

    const totals = emptyMutableBreakdown();
    const subagentTotals = emptyMutableBreakdown();
    const children: Array<TreeChildUsage> = [];
    let subagentCount = 0;

    for (const row of threadRows) {
      const meta = threadMetaById.get(row.thread_id);
      const tokens = tokensByThreadId.get(row.thread_id);
      const outcomes = outcomesByThreadId.get(row.thread_id);
      if (meta === undefined || tokens === undefined || outcomes === undefined) continue;

      addBreakdown(totals, tokens);
      if (meta.relationshipToParent === "subagent") {
        subagentCount += 1;
        addBreakdown(subagentTotals, tokens);
      }

      children.push({
        threadId: meta.threadId,
        parentThreadId: meta.parentThreadId,
        relationshipToParent: meta.relationshipToParent,
        providerInstanceId: meta.providerInstanceId,
        tokens: toTokenBreakdown(tokens),
        outcomes,
      });
    }

    return {
      rootThreadId,
      threadCount: children.length,
      subagentCount,
      totals: toTokenBreakdown(totals),
      subagentTotals: toTokenBreakdown(subagentTotals),
      outcomes: treeOutcomes,
      children,
    } satisfies TreeUsageSummary;
  });

  return TreeObservatoryService.of({ getTreeSummary });
});

export const layer = Layer.effect(TreeObservatoryService, make);
