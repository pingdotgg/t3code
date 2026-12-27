import {
  type WrappedHistory,
  type WrappedModel,
  WrappedReadError,
} from "@t3tools/contracts/wrapped";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import { COMPARED_FROM, WRAPPED_FROM, WRAPPED_UNTIL } from "@t3tools/shared/wrappedEveryone";
import { wrappedFamilyOf } from "@t3tools/shared/wrappedReport";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { modelIdCandidates } from "../telemetry/ProviderDimensions.ts";
import * as UsageService from "../usage/UsageService.ts";
import { resolveModelAliases } from "../usage/usageAggregation.ts";
import { lookupRate, type RateTable } from "../usage/usagePricing.ts";
import { makeModelResolver } from "./modelNames.ts";

const readFailed = (cause: unknown) => new WrappedReadError({ cause });
const COMPARED_FROM_MS = Date.parse(COMPARED_FROM);
const WRAPPED_UNTIL_MS = Date.parse(WRAPPED_UNTIL);
const LIVE_CACHE_TTL_MS = 60_000;

export class WrappedService extends Context.Service<
  WrappedService,
  {
    /** This machine's year, from T3 Code's own history. Reads no provider files. */
    readonly read: () => Effect.Effect<WrappedHistory, WrappedReadError>;
  }
>()("t3/wrapped/WrappedService") {}

interface PromptRow {
  readonly messageId: string;
  readonly threadId: string;
  readonly sentAt: string;
  readonly source: string | null;
  readonly firstCharacter: string | null;
  readonly runId: string | null;
  readonly driver: string | null;
  readonly model: string | null;
}

interface TaskRow {
  readonly threadId: string;
  readonly endedAt: string;
  readonly fromDriver: string | null;
  readonly fromModel: string | null;
  readonly toDriver: string | null;
  readonly toModel: string | null;
}

interface TurnAndSpendRow {
  readonly threadId: string;
  readonly startedAt: string | null;
  readonly endedAt: string;
  readonly usageStatus: string | null;
  readonly model: string | null;
  readonly driver: string | null;
  /** The provider of this turn. A thread can switch, and keeps only its first as the default. */
  readonly ranBy: string | null;
  readonly localCommand: number | null;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly outputTokens: number | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const usage = yield* UsageService.UsageService;

  // Threads from before runs were stored have none. Their model is the last one the thread used.
  // Omit ORDER BY here: buildWrappedReport sorts prompts by sentAt, avoiding a SQLite temp B-tree.
  const readPrompts = sql<PromptRow>`
    SELECT
      message.message_id AS "messageId",
      message.thread_id AS "threadId",
      message.created_at AS "sentAt",
      json_extract(message.payload_json, '$.creationSource') AS "source",
      substr(ltrim(json_extract(message.payload_json, '$.text')), 1, 1) AS "firstCharacter",
      run.run_id AS "runId",
      COALESCE(run.provider, thread.default_provider) AS "driver",
      json_extract(COALESCE(run.payload_json, thread.payload_json), '$.modelSelection.model')
        AS "model"
    FROM orchestration_v2_projection_messages AS message
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = message.thread_id
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = message.run_id
    WHERE message.role = 'user'
      AND message.created_at >= ${WRAPPED_FROM}
      AND message.created_at < ${WRAPPED_UNTIL}
      AND json_extract(message.payload_json, '$.createdBy') = 'user'
      -- A scheduled task sends its prompt as the person who made it.
      AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
      -- Imported history was typed in another app or on another computer.
      AND NOT (
        run.run_id IS NULL
        AND (message.thread_id LIKE 'import:%' OR message.thread_id LIKE 'thread:import:%')
      )
  `;

  const readSettledThreads = sql<{ readonly threadId: string; readonly settledAt: string }>`
    SELECT thread_id AS "threadId", json_extract(payload_json, '$.settledAt') AS "settledAt"
    FROM orchestration_v2_projection_threads
    WHERE json_extract(payload_json, '$.settledAt') >= ${WRAPPED_FROM}
      AND json_extract(payload_json, '$.settledAt') < ${WRAPPED_UNTIL}
  `;

  // Single pass over provider turns for both concurrency/away spans and full-year API-value spend.
  // Joining threads with deleted_at IS NULL is far faster than a NOT IN subquery on large DBs.
  const readTurnsAndSpend = sql<TurnAndSpendRow>`
    SELECT
      turn.thread_id AS "threadId",
      turn.started_at AS "startedAt",
      turn.completed_at AS "endedAt",
      json_extract(turn.payload_json, '$.turnTokenUsage.usageStatus') AS "usageStatus",
      COALESCE(
        json_extract(turn.payload_json, '$.turnTokenUsage.models[0]'),
        json_extract(turn.payload_json, '$.model'),
        json_extract(thread.payload_json, '$.modelSelection.model')
      ) AS "model",
      thread.default_provider AS "driver",
      COALESCE(ran.driver, ran.provider, thread.default_provider) AS "ranBy",
      json_extract(turn.payload_json, '$.turnTokenUsage.localCommand') AS "localCommand",
      json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens') AS "inputTokens",
      json_extract(turn.payload_json, '$.turnTokenUsage.cachedInputTokens') AS "cachedInputTokens",
      json_extract(turn.payload_json, '$.turnTokenUsage.cacheCreationTokens') AS "cacheCreationTokens",
      json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens') AS "outputTokens"
    FROM orchestration_v2_projection_provider_turns AS turn
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = turn.thread_id
    LEFT JOIN orchestration_v2_projection_provider_threads AS ran
      ON ran.provider_thread_id = turn.provider_thread_id
    WHERE thread.deleted_at IS NULL
      AND turn.completed_at >= ${WRAPPED_FROM}
      AND turn.completed_at < ${WRAPPED_UNTIL}
  `;

  const readTasks = sql<TaskRow>`
    SELECT
      task.thread_id AS "threadId",
      task.completed_at AS "endedAt",
      run.provider AS "fromDriver",
      json_extract(run.payload_json, '$.modelSelection.model') AS "fromModel",
      task.driver AS "toDriver",
      json_extract(task.payload_json, '$.model') AS "toModel"
    FROM orchestration_v2_projection_subagents AS task
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = task.run_id
    WHERE task.origin = 'app_owned'
      AND task.completed_at >= ${WRAPPED_FROM}
      AND task.completed_at < ${WRAPPED_UNTIL}
  `;

  let cached: {
    readonly key: string;
    readonly computedAtMs: number;
    readonly value: WrappedHistory;
  } | null = null;
  let inflight: {
    readonly key: string;
    readonly deferred: Deferred.Deferred<WrappedHistory, WrappedReadError>;
  } | null = null;

  const compute = Effect.fn("WrappedService.compute")(function* (
    aliases: ReadonlyMap<string, string>,
  ) {
    const resolveModel = makeModelResolver(aliases, yield* providers.getProviders);
    const [promptRows, settledRows, turnRows, taskRows, rateTable] = yield* Effect.all([
      readPrompts.pipe(readOnly, Effect.mapError(readFailed)),
      readSettledThreads.pipe(readOnly, Effect.mapError(readFailed)),
      readTurnsAndSpend.pipe(readOnly, Effect.mapError(readFailed)),
      readTasks.pipe(readOnly, Effect.mapError(readFailed)),
      usage.readRates.pipe(Effect.catchCause(() => Effect.succeed<RateTable | null>(null))),
    ]);

    const threads = new Map<string, number>();
    const thread = (id: string) => {
      const index = threads.get(id) ?? threads.size;
      threads.set(id, index);
      return index;
    };
    const models: WrappedModel[] = [];
    const modelIndexes = new Map<string, number>();
    const model = (driver: string | null, id: string | null) => {
      const named = id === null ? null : resolveModel(id, driver);
      if (!named) return undefined;
      const known = modelIndexes.get(named.name);
      if (known !== undefined) return known;
      modelIndexes.set(named.name, models.length);
      return models.push({ name: named.name, family: wrappedFamilyOf(driver, named.slug) }) - 1;
    };

    const rateCache = new Map<string, ReturnType<typeof lookupRate>>();
    const rateFor = (table: RateTable, rawModel: string, namedSlug: string | undefined) => {
      const hit = rateCache.get(rawModel);
      if (hit !== undefined) return hit;
      let found: ReturnType<typeof lookupRate> = null;
      for (const candidate of [
        rawModel,
        ...modelIdCandidates(aliases.get(rawModel) ?? rawModel),
        ...(namedSlug ? [namedSlug] : []),
      ]) {
        const rate = lookupRate(table, candidate);
        if (rate !== null) {
          found = rate;
          break;
        }
      }
      rateCache.set(rawModel, found);
      return found;
    };

    const turns: Array<readonly [number, number, number]> = [];
    const spendTotals = new Map<
      string,
      { t: number; m: number | undefined; d: string; usd: number }
    >();
    const dayTotals = new Map<string, { t: number; dayMs: number; usd: number }>();
    const dayModelTotals = new Map<
      string,
      { t: number; dayMs: number; m: number | undefined; d: string; usd: number }
    >();
    const countedByProvider = new Map<string, { turns: number; usd: number }>();
    const missedTurns = new Map<string, { t: number; dayMs: number; d: string; turns: number }>();
    let earliestAt = Infinity;
    let recentUncounted = false;

    for (const row of turnRows) {
      const endedAt = Date.parse(row.endedAt);
      if (row.startedAt !== null && endedAt >= COMPARED_FROM_MS) {
        turns.push([thread(row.threadId), Date.parse(row.startedAt), endedAt]);
      }
      if (rateTable === null || row.localCommand === 1) continue;
      const provider = row.ranBy ?? "";
      const dayMs = Math.floor(endedAt / 86_400_000) * 86_400_000;
      if (row.usageStatus !== "complete") {
        if (!Number.isFinite(endedAt)) continue;
        if (endedAt >= COMPARED_FROM_MS) recentUncounted = true;
        // A stopped or failed turn has a status. Only one without usage tells of a time before
        // its provider's turns were counted, which is what moves the start of the period.
        if (row.usageStatus !== null) continue;
        const t = thread(row.threadId);
        const missedKey = `${t}:${dayMs}:${provider}`;
        const missed = missedTurns.get(missedKey);
        if (missed) missed.turns += 1;
        else missedTurns.set(missedKey, { t, dayMs, d: provider, turns: 1 });
        continue;
      }
      if (row.model === null) continue;
      const inputTokens = row.inputTokens ?? 0;
      const outputTokens = row.outputTokens ?? 0;
      if (inputTokens <= 0 && outputTokens <= 0) continue;
      const named = resolveModel(row.model);
      const rate = rateFor(rateTable, row.model, named?.slug);
      if (rate === null) continue;
      // Stored counts are per-turn totals (not per-request), so use base rates to avoid overcharging.
      const cachedTokens = Math.min(inputTokens, Math.max(0, row.cachedInputTokens ?? 0));
      const cacheWrite = Math.min(
        Math.max(0, inputTokens - cachedTokens),
        Math.max(0, row.cacheCreationTokens ?? 0),
      );
      const uncached = Math.max(0, inputTokens - cachedTokens - cacheWrite);
      const usd =
        uncached * rate.inputCostPerToken +
        cachedTokens * (rate.cacheReadCostPerToken ?? rate.inputCostPerToken) +
        cacheWrite * rate.cacheCreationCostPerToken +
        outputTokens * rate.outputCostPerToken;
      if (!(usd > 0) || !Number.isFinite(usd)) continue;
      if (Number.isFinite(endedAt) && endedAt < earliestAt) earliestAt = endedAt;
      const t = thread(row.threadId);
      const m = model(row.ranBy, row.model);
      const key = `${t}:${m ?? ""}:${provider}`;
      const existing = spendTotals.get(key);
      if (existing) existing.usd += usd;
      else spendTotals.set(key, { t, m, d: provider, usd });
      const counted = countedByProvider.get(provider);
      if (counted) {
        counted.turns += 1;
        counted.usd += usd;
      } else countedByProvider.set(provider, { turns: 1, usd });
      if (Number.isFinite(endedAt)) {
        const dayKey = `${t}:${dayMs}`;
        const existingDay = dayTotals.get(dayKey);
        if (existingDay) existingDay.usd += usd;
        else dayTotals.set(dayKey, { t, dayMs, usd });
        const dayModelKey = `${dayKey}:${m ?? ""}:${provider}`;
        const existingDayModel = dayModelTotals.get(dayModelKey);
        if (existingDayModel) existingDayModel.usd += usd;
        else dayModelTotals.set(dayModelKey, { t, dayMs, m, d: provider, usd });
      }
    }

    const spend: WrappedHistory["spend"] =
      rateTable === null
        ? undefined
        : {
            since: Number.isFinite(earliestAt) ? earliestAt : 0,
            items: Array.from(spendTotals.values())
              .map(({ t, m, d, usd }) => ({
                t,
                ...(m === undefined ? {} : { m }),
                d,
                usd: Math.round(usd * 100) / 100,
              }))
              .filter((item) => item.usd > 0),
            byDay: Array.from(dayTotals.values())
              .map(({ t, dayMs, usd }) => [t, dayMs, Math.round(usd * 100) / 100] as const)
              .filter(([, , usd]) => usd > 0),
            // Finer than cents: a period sums many of these, and cheap turns would round away.
            days: Array.from(dayModelTotals.values()).map(
              ({ t, dayMs, m, d, usd }) =>
                [t, dayMs, m ?? null, d, Math.round(usd * 10_000) / 10_000] as const,
            ),
            missed: Array.from(
              missedTurns.values(),
              ({ t, dayMs, d, turns: missed }) => [t, dayMs, d, missed] as const,
            ),
            ...(recentUncounted ? { recentUncounted: 1 as const } : {}),
            counted: Array.from(
              countedByProvider,
              ([d, { turns: priced, usd }]) =>
                [d, priced, Math.round(usd * 10_000) / 10_000] as const,
            ),
          };

    const prompts = promptRows
      .map((row): WrappedHistory["prompts"][number] => {
        const named = model(row.driver, row.model);
        const typed =
          row.firstCharacter !== "/" &&
          !row.messageId.startsWith("async-answer:") &&
          (row.source !== "server" || row.runId === null);
        return {
          t: thread(row.threadId),
          at: Date.parse(row.sentAt),
          f:
            named === undefined
              ? wrappedFamilyOf(row.driver, row.model ?? "")
              : models[named]!.family,
          // A thread without stored runs only knows the last model it used.
          ...(row.runId === null || named === undefined ? {} : { m: named }),
          ...(row.source === "mobile" ? { phone: 1 } : {}),
          ...(typed ? {} : { untyped: 1 }),
        };
      })
      .sort((a, b) => a.at - b.at);

    return {
      prompts,
      settled: settledRows.map((row) => [thread(row.threadId), Date.parse(row.settledAt)] as const),
      turns,
      tasks: taskRows.map((row) => {
        const from = model(row.fromDriver, row.fromModel);
        const to = model(row.toDriver, row.toModel);
        return {
          t: thread(row.threadId),
          at: Date.parse(row.endedAt),
          ...(from === undefined ? {} : { from }),
          ...(to === undefined ? {} : { to }),
        };
      }),
      ...(spend === undefined ? {} : { spend }),
      threads: Array.from(threads.keys()),
      models,
      namesRetired: 1,
    } satisfies WrappedHistory;
  });

  const read = Effect.fn("WrappedService.read")(function* () {
    const { usageModelAliases } = yield* settings.getSettings.pipe(Effect.mapError(readFailed));
    const aliases = resolveModelAliases(usageModelAliases);
    const key = Array.from(aliases, ([from, to]) => `${from}\0${to}`)
      .sort()
      .join("\n");
    const now = yield* Clock.currentTimeMillis;
    if (
      cached !== null &&
      cached.key === key &&
      cached.value.spend !== undefined &&
      (now >= WRAPPED_UNTIL_MS || now - cached.computedAtMs < LIVE_CACHE_TTL_MS)
    ) {
      return cached.value;
    }

    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (inflight !== null && inflight.key === key) return inflight.deferred;
        const created = Deferred.makeUnsafe<WrappedHistory, WrappedReadError>();
        const entry = { key, deferred: created };
        inflight = entry;
        // Detach so caller interruption cannot stall other concurrent waiters.
        yield* compute(aliases).pipe(
          Effect.tap((value) =>
            Effect.gen(function* () {
              if (value.spend === undefined) return;
              cached = { key, computedAtMs: yield* Clock.currentTimeMillis, value };
            }),
          ),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (inflight === entry) inflight = null;
            }).pipe(Effect.andThen(Deferred.done(created, exit))),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    );
    return yield* Deferred.await(deferred);
  });

  return WrappedService.of({ read });
});

export const layer = Layer.effect(WrappedService, make);
