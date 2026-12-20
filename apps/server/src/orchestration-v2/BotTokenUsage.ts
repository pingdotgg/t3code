import type {
  BotSyncedTokenBucket,
  BotSyncedTokenItemMeta,
  BotTokenUsage,
  BotTokenUsageHour,
  BotTokenUsageItem,
  BotTokenUsageRemoteDelegation,
  BotTokenUsageRunningTurn,
  BotTokenUsageSource,
  BotTokenUsageWindow,
  EnvironmentId,
  GetBotTokenUsageInput,
  ThreadId,
  UsagePricingStatus,
  UsageTokenTotals,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Types from "effect/Types";

import type * as UsageService from "../usage/UsageService.ts";

const WINDOW_HOURS: Record<BotTokenUsageWindow, number> = {
  "24h": 24,
  "7d": 7 * 24,
  "30d": 30 * 24,
};
const ONE_HOUR_CACHE_TTL_MS = 3_600_000;
const OPEN_SUBAGENT_STATUSES = new Set(["running", "pending", "waiting"]);

const encodeDelegations = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
);

interface EdgeRow {
  readonly thread_id: ThreadId;
  readonly child_thread_id: ThreadId;
  readonly origin: "app_owned" | "provider_native";
}

interface RootSubagentRow {
  readonly child_thread_id: ThreadId | null;
  readonly status: string;
  readonly started_at: string | null;
  readonly updated_at: string;
  readonly title: string | null;
  readonly thread_title: string | null;
  readonly remote_environment_id: EnvironmentId | null;
  readonly remote_thread_id: ThreadId | null;
  readonly remote_title: string | null;
}

interface TurnRow {
  readonly thread_id: ThreadId;
  readonly delegation_thread_id: ThreadId | null;
  readonly live: number;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly run_id: string | null;
  readonly scheduled_task_id: string | null;
  readonly scheduled_task_title: string | null;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly cached_input_tokens: number | null;
  readonly cache_creation_tokens: number | null;
  readonly reasoning_tokens: number | null;
  readonly local_command: number | null;
  readonly other_input_tokens: number | null;
  readonly other_output_tokens: number | null;
  readonly usage_model: string | null;
  readonly turn_model: string | null;
  readonly used_tokens: number | null;
  readonly request_input_tokens: number | null;
  readonly prompt_cache_ttl_ms: number | null;
}

type PricedTurn = Parameters<UsageService.UsageService["Service"]["priceTurns"]>[0][number];

interface ItemAccumulator {
  readonly item: Types.Mutable<Omit<BotTokenUsageItem, "totals" | "running">>;
  readonly totals: Types.Mutable<UsageTokenTotals>;
  readonly running: Array<Types.Mutable<BotTokenUsageRunningTurn>>;
  readonly runIds: Set<string>;
  readonly tokensByModel: Map<string, number>;
}

const emptyTotals = (): Types.Mutable<UsageTokenTotals> => ({
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
});

const tokenSum = (totals: UsageTokenTotals) =>
  totals.uncachedInputTokens +
  totals.cachedInputTokens +
  totals.cacheCreationTokens +
  totals.outputTokens;

/** `inputTokens` includes cache reads and writes; reasoning is part of output. */
const turnTotals = (row: TurnRow): UsageTokenTotals | null => {
  if (row.input_tokens === null && row.output_tokens === null) return null;
  const cachedInputTokens = row.cached_input_tokens ?? 0;
  const cacheCreationTokens = row.cache_creation_tokens ?? 0;
  return {
    uncachedInputTokens: Math.max(
      0,
      (row.input_tokens ?? 0) - cachedInputTokens - cacheCreationTokens,
    ),
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens: row.output_tokens ?? 0,
    reasoningTokens: row.reasoning_tokens ?? 0,
  };
};

const pricedTurn = (row: TurnRow, model: string, totals: UsageTokenTotals): PricedTurn => {
  const promptTokens =
    totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
  return {
    model,
    totals,
    cacheCreation1hTokens:
      row.prompt_cache_ttl_ms === ONE_HOUR_CACHE_TTL_MS ? totals.cacheCreationTokens : 0,
    modelCalls:
      row.request_input_tokens !== null && row.request_input_tokens > 0
        ? Math.ceil(promptTokens / row.request_input_tokens)
        : null,
  };
};

const later = (current: string | null, next: string | null) =>
  next !== null && (current === null || next > current) ? next : current;

/**
 * The token usage of a thread and everything it delegated, by source. A direct `app_owned` child
 * of the thread is its own delegation item with everything below it; a direct provider-native
 * child is the thread's own work.
 */
export const read = Effect.fn("BotTokenUsage.read")(function* (
  input: GetBotTokenUsageInput,
  priceTurns: UsageService.UsageService["Service"]["priceTurns"],
) {
  const sql = yield* SqlClient.SqlClient;
  const root = input.threadId;
  const now = yield* DateTime.now;
  const since = DateTime.formatIso(DateTime.subtract(now, { hours: WINDOW_HOURS[input.window] }));

  const { rootSubagents, turns } = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const edges = yield* sql<EdgeRow>`
          WITH RECURSIVE tree(thread_id) AS (
            SELECT ${root}
            UNION
            SELECT s.child_thread_id
            FROM orchestration_v2_projection_subagents s
            JOIN tree ON s.thread_id = tree.thread_id
            WHERE s.child_thread_id IS NOT NULL
          )
          SELECT s.thread_id, s.child_thread_id, s.origin
          FROM orchestration_v2_projection_subagents s
          WHERE s.thread_id IN (SELECT thread_id FROM tree) AND s.child_thread_id IS NOT NULL
          ORDER BY s.started_at, s.subagent_id
        `;
        const delegations = delegationsByThread(root, edges);
        const rootSubagents = yield* sql<RootSubagentRow>`
          SELECT
            s.child_thread_id,
            s.status,
            s.started_at,
            s.updated_at,
            json_extract(s.payload_json, '$.title') AS title,
            th.title AS thread_title,
            json_extract(s.payload_json, '$.remoteChild.environmentId') AS remote_environment_id,
            json_extract(s.payload_json, '$.remoteChild.threadId') AS remote_thread_id,
            json_extract(s.payload_json, '$.remoteChild.title') AS remote_title
          FROM orchestration_v2_projection_subagents s
          LEFT JOIN orchestration_v2_projection_threads th ON th.thread_id = s.child_thread_id
          WHERE s.thread_id = ${root} AND s.origin = 'app_owned'
          ORDER BY s.updated_at, s.subagent_id
        `;
        const turns = yield* sql<TurnRow>`
          WITH turns AS (
            SELECT
              t.thread_id,
              delegation.value AS delegation_thread_id,
              (t.status = 'running' AND (
                a.status = 'running'
                OR (t.run_attempt_id IS NULL AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents live_child
                  WHERE live_child.child_thread_id = t.thread_id
                    AND live_child.status IN ('pending', 'running', 'waiting')
                ))
              )) AS live,
              t.started_at,
              t.completed_at,
              a.run_id,
              CASE WHEN t.thread_id = ${root} THEN (
                SELECT json_extract(m.payload_json, '$.scheduledTaskId')
                FROM orchestration_v2_projection_messages m
                WHERE m.run_id = a.run_id AND m.role = 'user'
                ORDER BY m.created_at, m.message_id
                LIMIT 1
              ) END AS scheduled_task_id,
              json_extract(t.payload_json, '$.turnTokenUsage.inputTokens') AS input_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.outputTokens') AS output_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.cachedInputTokens') AS cached_input_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.cacheCreationTokens') AS cache_creation_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.reasoningTokens') AS reasoning_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.localCommand') AS local_command,
              json_extract(t.payload_json, '$.turnTokenUsage.otherUsage.inputTokens') AS other_input_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.otherUsage.outputTokens') AS other_output_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.models[0]') AS usage_model,
              json_extract(t.payload_json, '$.model') AS turn_model,
              json_extract(t.payload_json, '$.tokenUsage.usedTokens') AS used_tokens,
              json_extract(t.payload_json, '$.tokenUsage.inputTokens') AS request_input_tokens,
              json_extract(t.payload_json, '$.tokenUsage.promptCacheTtlMs') AS prompt_cache_ttl_ms
            FROM orchestration_v2_projection_provider_turns t
            LEFT JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
            JOIN json_each(${encodeDelegations(Object.fromEntries(delegations))}) delegation
              ON delegation.key = t.thread_id
            -- A turn can stay running after its attempt ended, so the attempt decides what is live; a
            -- native child's turn has no attempt, so its subagent record does.
            WHERE (
                (t.status = 'running' AND (
                a.status = 'running'
                OR (t.run_attempt_id IS NULL AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents live_child
                  WHERE live_child.child_thread_id = t.thread_id
                    AND live_child.status IN ('pending', 'running', 'waiting')
                ))
              ))
                OR (t.status <> 'pending' AND COALESCE(t.completed_at, t.started_at) >= ${since})
              )
          )
          SELECT turns.*, st.title AS scheduled_task_title
          FROM turns
          LEFT JOIN scheduled_tasks st ON st.task_id = turns.scheduled_task_id
        `;
        return { rootSubagents, turns };
      }),
    )
    .pipe(NodeSqliteClient.readOnly);

  const latestByChild = new Map<ThreadId, RootSubagentRow>();
  for (const row of rootSubagents) {
    if (row.child_thread_id !== null) latestByChild.set(row.child_thread_id, row);
  }

  const items = new Map<string, ItemAccumulator>();
  const itemFor = (
    key: string,
    source: BotTokenUsageSource,
    fields: Pick<BotTokenUsageItem, "title" | "threadId" | "status">,
  ) => {
    let accumulator = items.get(key);
    if (accumulator === undefined) {
      accumulator = {
        item: {
          key,
          source,
          ...fields,
          model: null,
          runs: 0,
          cacheWriteReported: false,
          costUsd: null,
          unpricedTurns: 0,
          unmeasuredTurns: 0,
          otherTokens: null,
          lastActivityAt: null,
        },
        totals: emptyTotals(),
        running: [],
        runIds: new Set(),
        tokensByModel: new Map(),
      };
      items.set(key, accumulator);
    }
    return accumulator;
  };
  itemFor("main", "main", { title: null, threadId: null, status: null });

  const hours = new Map<string, Types.Mutable<BotTokenUsageHour>>();
  const toPrice: Array<{
    readonly turn: PricedTurn;
    readonly apply: (cost: number | null) => void;
  }> = [];

  for (const row of turns) {
    if (row.local_command === 1) continue;
    const delegation = row.delegation_thread_id;
    const subagent = delegation === null ? undefined : latestByChild.get(delegation);
    const accumulator =
      delegation !== null
        ? itemFor(`delegation:${delegation}`, "delegation", {
            title: subagent?.thread_title ?? subagent?.title ?? null,
            threadId: delegation,
            status: subagent?.status ?? null,
          })
        : row.scheduled_task_id !== null
          ? itemFor(`routine:${row.scheduled_task_id}`, "routine", {
              title: row.scheduled_task_title,
              threadId: null,
              status: null,
            })
          : itemFor("main", "main", { title: null, threadId: null, status: null });
    const { item } = accumulator;
    const activityAt = row.completed_at ?? row.started_at;
    item.lastActivityAt = later(item.lastActivityAt, activityAt);
    if (row.run_id !== null) accumulator.runIds.add(row.run_id);

    const totals = turnTotals(row);
    const model = row.usage_model ?? row.turn_model;
    if (row.live === 1) {
      const running: Types.Mutable<BotTokenUsageRunningTurn> = {
        threadId: row.thread_id,
        startedAt: row.started_at,
        totals,
        costUsd: null,
        contextTokens: row.used_tokens,
      };
      accumulator.running.push(running);
      if (totals !== null && model !== null) {
        toPrice.push({
          turn: pricedTurn(row, model, totals),
          apply: (cost) => {
            running.costUsd = cost;
          },
        });
      }
      continue;
    }

    if (row.cache_creation_tokens !== null) item.cacheWriteReported = true;
    const otherTokens = (row.other_input_tokens ?? 0) + (row.other_output_tokens ?? 0);
    if (row.other_input_tokens !== null || row.other_output_tokens !== null) {
      item.otherTokens = {
        inputTokens: (item.otherTokens?.inputTokens ?? 0) + (row.other_input_tokens ?? 0),
        outputTokens: (item.otherTokens?.outputTokens ?? 0) + (row.other_output_tokens ?? 0),
      };
    }
    const tokens = totals === null ? 0 : tokenSum(totals);
    const hourTokens = tokens + otherTokens;
    if (hourTokens > 0 && activityAt !== null) {
      const hourStart = `${activityAt.slice(0, 13)}:00:00.000Z`;
      let hour = hours.get(hourStart);
      if (hour === undefined) {
        hour = { hourStart, main: 0, routine: 0, delegation: 0 };
        hours.set(hourStart, hour);
      }
      hour[item.source] += hourTokens;
    }
    if (totals === null) {
      item.unmeasuredTurns += 1;
      continue;
    }
    const sum = accumulator.totals;
    sum.uncachedInputTokens += totals.uncachedInputTokens;
    sum.cachedInputTokens += totals.cachedInputTokens;
    sum.cacheCreationTokens += totals.cacheCreationTokens;
    sum.outputTokens += totals.outputTokens;
    sum.reasoningTokens += totals.reasoningTokens;
    if (model !== null) {
      accumulator.tokensByModel.set(model, (accumulator.tokensByModel.get(model) ?? 0) + tokens);
    }
    if (tokens === 0) continue;
    if (model === null) {
      item.unpricedTurns += 1;
      continue;
    }
    toPrice.push({
      turn: pricedTurn(row, model, totals),
      apply: (cost) => {
        if (cost === null) item.unpricedTurns += 1;
        else item.costUsd = (item.costUsd ?? 0) + cost;
      },
    });
  }

  const priced = yield* priceTurns(toPrice.map(({ turn }) => turn));
  toPrice.forEach(({ apply }, index) => apply(priced.costsUsd[index] ?? null));

  const remoteDelegations: Array<BotTokenUsageRemoteDelegation> = rootSubagents.flatMap((row) =>
    row.child_thread_id === null &&
    row.remote_environment_id !== null &&
    row.remote_thread_id !== null &&
    (OPEN_SUBAGENT_STATUSES.has(row.status) ||
      row.updated_at >= since ||
      (row.started_at !== null && row.started_at >= since))
      ? [
          {
            environmentId: row.remote_environment_id,
            threadId: row.remote_thread_id,
            title: row.title ?? row.remote_title,
            status: row.status,
          },
        ]
      : [],
  );

  const result: BotTokenUsage = {
    window: input.window,
    since,
    readAt: DateTime.formatIso(now),
    items: [...items.values()]
      .map(({ item, totals, running, runIds, tokensByModel }) => ({
        ...item,
        model:
          [...tokensByModel].reduce<[string, number] | null>(
            (best, entry) => (best === null || entry[1] > best[1] ? entry : best),
            null,
          )?.[0] ?? null,
        runs: runIds.size,
        totals,
        running: running.toSorted((left, right) =>
          (left.startedAt ?? "").localeCompare(right.startedAt ?? ""),
        ),
      }))
      .toSorted((left, right) =>
        left.key === "main"
          ? -1
          : right.key === "main"
            ? 1
            : (right.lastActivityAt ?? "").localeCompare(left.lastActivityAt ?? ""),
      ),
    hours: [...hours.values()].toSorted((left, right) =>
      left.hourStart.localeCompare(right.hourStart),
    ),
    remoteDelegations,
    pricing: priced.status,
  };
  return result;
});

const MAX_SYNCED_TOKEN_ITEMS = 200;
const MAX_SYNCED_TOKEN_BUCKETS = 1_500;

interface SyncedItemMetaAccumulator {
  readonly key: string;
  readonly source: BotTokenUsageSource;
  title: string | null;
  readonly threadId: ThreadId | null;
  readonly status: string | null;
  lastActivityAt: string | null;
  readonly tokensByModel: Map<string, number>;
  totalTokens: number;
}

interface SyncedBucketAccumulator {
  readonly hourStart: string;
  readonly itemKey: string;
  readonly source: BotTokenUsageSource;
  readonly totals: Types.Mutable<UsageTokenTotals>;
  readonly runIds: Set<string>;
  cacheWriteReported: boolean;
  costUsd: number | null;
  unpricedTurns: number;
  unmeasuredTurns: number;
  otherTokens: { inputTokens: number; outputTokens: number } | null;
}

export interface FinishedTokenBucketsResult {
  readonly items: ReadonlyArray<BotSyncedTokenItemMeta>;
  readonly buckets: ReadonlyArray<BotSyncedTokenBucket>;
  readonly pricing: UsagePricingStatus;
}

/**
 * Compact finished-turn token summaries rolled up per UTC hour and item over the last 30 days,
 * suitable for BotSync peer metadata snapshots. Includes only finished turns so running counts
 * never cause sync churn and peers can accurately slice 24h / 7d / 30d windows while offline.
 */
export const readFinishedBuckets = Effect.fn("BotTokenUsage.readFinishedBuckets")(function* (
  input: {
    readonly threadId: ThreadId;
    readonly sanitizeTitle?: (title: string | null, fallback: string) => string | null;
  },
  priceTurns: UsageService.UsageService["Service"]["priceTurns"],
) {
  const sql = yield* SqlClient.SqlClient;
  const root = input.threadId;
  const now = yield* DateTime.now;
  const since = DateTime.formatIso(DateTime.subtract(now, { hours: WINDOW_HOURS["30d"] }));

  const { rootSubagents, turns } = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const edges = yield* sql<EdgeRow>`
          WITH RECURSIVE tree(thread_id) AS (
            SELECT ${root}
            UNION
            SELECT s.child_thread_id
            FROM orchestration_v2_projection_subagents s
            JOIN tree ON s.thread_id = tree.thread_id
            WHERE s.child_thread_id IS NOT NULL
          )
          SELECT s.thread_id, s.child_thread_id, s.origin
          FROM orchestration_v2_projection_subagents s
          WHERE s.thread_id IN (SELECT thread_id FROM tree) AND s.child_thread_id IS NOT NULL
          ORDER BY s.started_at, s.subagent_id
        `;
        const delegations = delegationsByThread(root, edges);
        const rootSubagents = yield* sql<RootSubagentRow>`
          SELECT
            s.child_thread_id,
            s.status,
            s.started_at,
            s.updated_at,
            json_extract(s.payload_json, '$.title') AS title,
            th.title AS thread_title,
            json_extract(s.payload_json, '$.remoteChild.environmentId') AS remote_environment_id,
            json_extract(s.payload_json, '$.remoteChild.threadId') AS remote_thread_id,
            json_extract(s.payload_json, '$.remoteChild.title') AS remote_title
          FROM orchestration_v2_projection_subagents s
          LEFT JOIN orchestration_v2_projection_threads th ON th.thread_id = s.child_thread_id
          WHERE s.thread_id = ${root} AND s.origin = 'app_owned'
          ORDER BY s.updated_at, s.subagent_id
        `;
        const turns = yield* sql<TurnRow>`
          WITH turns AS (
            SELECT
              t.thread_id,
              delegation.value AS delegation_thread_id,
              0 AS live,
              t.started_at,
              t.completed_at,
              a.run_id,
              CASE WHEN t.thread_id = ${root} THEN (
                SELECT json_extract(m.payload_json, '$.scheduledTaskId')
                FROM orchestration_v2_projection_messages m
                WHERE m.run_id = a.run_id AND m.role = 'user'
                ORDER BY m.created_at, m.message_id
                LIMIT 1
              ) END AS scheduled_task_id,
              json_extract(t.payload_json, '$.turnTokenUsage.inputTokens') AS input_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.outputTokens') AS output_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.cachedInputTokens') AS cached_input_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.cacheCreationTokens') AS cache_creation_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.reasoningTokens') AS reasoning_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.localCommand') AS local_command,
              json_extract(t.payload_json, '$.turnTokenUsage.otherUsage.inputTokens') AS other_input_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.otherUsage.outputTokens') AS other_output_tokens,
              json_extract(t.payload_json, '$.turnTokenUsage.models[0]') AS usage_model,
              json_extract(t.payload_json, '$.model') AS turn_model,
              json_extract(t.payload_json, '$.tokenUsage.usedTokens') AS used_tokens,
              json_extract(t.payload_json, '$.tokenUsage.inputTokens') AS request_input_tokens,
              json_extract(t.payload_json, '$.tokenUsage.promptCacheTtlMs') AS prompt_cache_ttl_ms
            FROM orchestration_v2_projection_provider_turns t
            LEFT JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
            JOIN json_each(${encodeDelegations(Object.fromEntries(delegations))}) delegation
              ON delegation.key = t.thread_id
            WHERE t.status <> 'pending'
              AND t.status <> 'running'
              AND COALESCE(t.completed_at, t.started_at) >= ${since}
          )
          SELECT turns.*, st.title AS scheduled_task_title
          FROM turns
          LEFT JOIN scheduled_tasks st ON st.task_id = turns.scheduled_task_id
        `;
        return { rootSubagents, turns };
      }),
    )
    .pipe(NodeSqliteClient.readOnly);

  const latestByChild = new Map<ThreadId, RootSubagentRow>();
  for (const row of rootSubagents) {
    if (row.child_thread_id !== null) latestByChild.set(row.child_thread_id, row);
  }

  const sanitize = input.sanitizeTitle ?? ((value: string | null) => value);
  const items = new Map<string, SyncedItemMetaAccumulator>();
  const itemFor = (
    key: string,
    source: BotTokenUsageSource,
    fields: {
      readonly title: string | null;
      readonly threadId: ThreadId | null;
      readonly status: string | null;
    },
  ) => {
    let entry = items.get(key);
    if (entry === undefined) {
      entry = {
        key,
        source,
        title:
          fields.title === null
            ? null
            : sanitize(fields.title, source === "routine" ? "Routine" : "Delegated task"),
        threadId: fields.threadId,
        status: fields.status,
        lastActivityAt: null,
        tokensByModel: new Map(),
        totalTokens: 0,
      };
      items.set(key, entry);
    }
    return entry;
  };
  itemFor("main", "main", { title: null, threadId: null, status: null });

  const buckets = new Map<string, SyncedBucketAccumulator>();
  const toPrice: Array<{
    readonly turn: PricedTurn;
    readonly apply: (cost: number | null) => void;
  }> = [];

  for (const row of turns) {
    if (row.local_command === 1) continue;
    const activityAt = row.completed_at ?? row.started_at;
    if (activityAt === null) continue;
    const hourStart = `${activityAt.slice(0, 13)}:00:00.000Z`;
    const delegation = row.delegation_thread_id;
    const subagent = delegation === null ? undefined : latestByChild.get(delegation);
    const meta =
      delegation !== null
        ? itemFor(`delegation:${delegation}`, "delegation", {
            title: subagent?.thread_title ?? subagent?.title ?? null,
            threadId: delegation,
            status: subagent?.status ?? null,
          })
        : row.scheduled_task_id !== null
          ? itemFor(`routine:${row.scheduled_task_id}`, "routine", {
              title: row.scheduled_task_title,
              threadId: null,
              status: null,
            })
          : itemFor("main", "main", { title: null, threadId: null, status: null });

    meta.lastActivityAt = later(meta.lastActivityAt, activityAt);

    const bucketKey = `${hourStart}\u0000${meta.key}`;
    let bucket = buckets.get(bucketKey);
    if (bucket === undefined) {
      bucket = {
        hourStart,
        itemKey: meta.key,
        source: meta.source,
        totals: emptyTotals(),
        runIds: new Set(),
        cacheWriteReported: false,
        costUsd: null,
        unpricedTurns: 0,
        unmeasuredTurns: 0,
        otherTokens: null,
      };
      buckets.set(bucketKey, bucket);
    }
    if (row.run_id !== null) bucket.runIds.add(row.run_id);

    if (row.cache_creation_tokens !== null) bucket.cacheWriteReported = true;
    const otherTokens = (row.other_input_tokens ?? 0) + (row.other_output_tokens ?? 0);
    if (row.other_input_tokens !== null || row.other_output_tokens !== null) {
      bucket.otherTokens = {
        inputTokens: (bucket.otherTokens?.inputTokens ?? 0) + (row.other_input_tokens ?? 0),
        outputTokens: (bucket.otherTokens?.outputTokens ?? 0) + (row.other_output_tokens ?? 0),
      };
    }

    const totals = turnTotals(row);
    const model = row.usage_model ?? row.turn_model;
    if (totals === null) {
      bucket.unmeasuredTurns += 1;
      meta.totalTokens += otherTokens;
      continue;
    }

    const tokens = tokenSum(totals);
    meta.totalTokens += tokens + otherTokens;
    bucket.totals.uncachedInputTokens += totals.uncachedInputTokens;
    bucket.totals.cachedInputTokens += totals.cachedInputTokens;
    bucket.totals.cacheCreationTokens += totals.cacheCreationTokens;
    bucket.totals.outputTokens += totals.outputTokens;
    bucket.totals.reasoningTokens += totals.reasoningTokens;
    if (model !== null) {
      meta.tokensByModel.set(model, (meta.tokensByModel.get(model) ?? 0) + tokens);
    }
    if (tokens === 0) continue;
    if (model === null) {
      bucket.unpricedTurns += 1;
      continue;
    }
    const targetBucket = bucket;
    toPrice.push({
      turn: pricedTurn(row, model, totals),
      apply: (cost) => {
        if (cost === null) targetBucket.unpricedTurns += 1;
        else targetBucket.costUsd = (targetBucket.costUsd ?? 0) + cost;
      },
    });
  }

  const priced = yield* priceTurns(toPrice.map(({ turn }) => turn));
  toPrice.forEach(({ apply }, index) => apply(priced.costsUsd[index] ?? null));

  const sortedItems = [...items.values()]
    .toSorted((left, right) =>
      left.key === "main"
        ? -1
        : right.key === "main"
          ? 1
          : (right.lastActivityAt ?? "").localeCompare(left.lastActivityAt ?? "") ||
            right.totalTokens - left.totalTokens,
    )
    .slice(0, MAX_SYNCED_TOKEN_ITEMS);
  const keptItemKeys = new Set(sortedItems.map((entry) => entry.key));

  const syncedItems: BotSyncedTokenItemMeta[] = sortedItems.map((entry) => {
    const model =
      [...entry.tokensByModel].reduce<[string, number] | null>(
        (best, candidate) => (best === null || candidate[1] > best[1] ? candidate : best),
        null,
      )?.[0] ?? null;
    return {
      key: entry.key.slice(0, 160),
      source: entry.source,
      title: entry.title === null ? null : entry.title.slice(0, 200),
      threadId: entry.threadId,
      status: entry.status === null ? null : entry.status.slice(0, 40),
      model: model === null ? null : model.slice(0, 120),
      lastActivityAt: entry.lastActivityAt,
    };
  });

  const syncedBuckets: BotSyncedTokenBucket[] = [...buckets.values()]
    .filter((entry) => keptItemKeys.has(entry.itemKey))
    .toSorted(
      (left, right) =>
        right.hourStart.localeCompare(left.hourStart) || left.itemKey.localeCompare(right.itemKey),
    )
    .slice(0, MAX_SYNCED_TOKEN_BUCKETS)
    .toSorted(
      (left, right) =>
        left.hourStart.localeCompare(right.hourStart) || left.itemKey.localeCompare(right.itemKey),
    )
    .map((entry) => ({
      hourStart: entry.hourStart,
      itemKey: entry.itemKey.slice(0, 160),
      source: entry.source,
      runs: entry.runIds.size,
      totals: entry.totals,
      cacheWriteReported: entry.cacheWriteReported,
      costUsd: entry.costUsd,
      unpricedTurns: entry.unpricedTurns,
      unmeasuredTurns: entry.unmeasuredTurns,
      otherTokens: entry.otherTokens,
    }));

  const result: FinishedTokenBucketsResult = {
    items: syncedItems,
    buckets: syncedBuckets,
    pricing: priced.status,
  };
  return result;
});

/**
 * Each reachable thread's delegation: the direct `app_owned` child of the root it sits under, or
 * null for the root's own work. The first path that reaches a thread wins, so a cycle cannot loop.
 */
const delegationsByThread = (root: ThreadId, edges: ReadonlyArray<EdgeRow>) => {
  const children = Map.groupBy(edges, (edge) => edge.thread_id);
  const delegations = new Map<ThreadId, ThreadId | null>([[root, null]]);
  const queue: ThreadId[] = [root];
  for (const parent of queue) {
    const parentDelegation = delegations.get(parent)!;
    for (const edge of children.get(parent) ?? []) {
      if (delegations.has(edge.child_thread_id)) continue;
      delegations.set(
        edge.child_thread_id,
        parent === root && edge.origin === "app_owned" ? edge.child_thread_id : parentDelegation,
      );
      queue.push(edge.child_thread_id);
    }
  }
  return delegations;
};
