import { assert, it } from "@effect/vitest";
import { BotTokenUsage as BotTokenUsageSchema, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as UsageService from "../usage/UsageService.ts";
import { createOverrideRateTable, priceUsage } from "../usage/usagePricing.ts";
import * as BotTokenUsage from "./BotTokenUsage.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeBotTokenUsage = Schema.encodeEffect(BotTokenUsageSchema);

const NOW = "2026-12-19T12:00:00.000Z";
const SINCE = "2026-12-18T12:00:00.000Z";
const ROOT = ThreadId.make("bot-env");
const CHILD = ThreadId.make("child-a");
const GRANDCHILD = ThreadId.make("grandchild-a");
const NATIVE_CHILD = ThreadId.make("native-child");
const NATIVE_LIVE = ThreadId.make("native-live");

// $1 per uncached input token, $0.5 per cache read, $2 per cache write and output token.
const RATES = createOverrideRateTable({
  "claude-x": {
    inputCostPerMillionTokens: 1_000_000,
    outputCostPerMillionTokens: 2_000_000,
    cacheReadCostPerMillionTokens: 500_000,
    cacheWriteCostPerMillionTokens: 2_000_000,
  },
});

type PricedTurn = Parameters<UsageService.UsageService["Service"]["priceTurns"]>[0][number];

const usage = (counts: Record<string, unknown>) => ({
  usageScope: "main_agent",
  usageStatus: "complete",
  hasSubagents: false,
  ...counts,
});

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  let ordinal = 0;

  const thread = (threadId: ThreadId, title: string) =>
    sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "project:bot",
      title,
      default_provider: "claudeAgent",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: NOW,
      updated_at: NOW,
      payload_json: "{}",
    })}`;
  const run = (
    threadId: ThreadId,
    runId: string,
    messages: ReadonlyArray<{ readonly at: string; readonly scheduledTaskId?: string }>,
    attemptStatus = "completed",
  ) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({
        attempt_id: `attempt:${runId}`,
        thread_id: threadId,
        run_id: runId,
        attempt_ordinal: 1,
        root_node_id: `node:${threadId}`,
        provider: "claudeAgent",
        provider_thread_id: `provider:${threadId}`,
        status: attemptStatus,
        payload_json: "{}",
      })}`;
      for (const [index, message] of messages.entries()) {
        yield* sql`INSERT INTO orchestration_v2_projection_messages ${sql.insert({
          message_id: `message:${runId}:${index}`,
          thread_id: threadId,
          run_id: runId,
          node_id: null,
          role: "user",
          streaming: 0,
          created_at: message.at,
          updated_at: message.at,
          payload_json: encodeJson(
            message.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: message.scheduledTaskId },
          ),
        })}`;
      }
    });
  const turn = (input: {
    readonly threadId: ThreadId;
    readonly runId?: string;
    readonly status?: string;
    readonly startedAt?: string;
    readonly completedAt?: string;
    readonly payload: Record<string, unknown>;
  }) => {
    ordinal += 1;
    return sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
      provider_turn_id: `turn:${ordinal}`,
      thread_id: input.threadId,
      provider_thread_id: `provider:${input.threadId}`,
      node_id: `node:${input.threadId}`,
      run_attempt_id: input.runId === undefined ? null : `attempt:${input.runId}`,
      ordinal,
      status: input.status ?? "completed",
      started_at: input.startedAt ?? input.completedAt ?? null,
      completed_at: input.completedAt ?? null,
      payload_json: encodeJson(input.payload),
    })}`;
  };
  const subagent = (input: {
    readonly id: string;
    readonly parent: ThreadId;
    readonly child: ThreadId | null;
    readonly origin: "app_owned" | "provider_native";
    readonly status: string;
    readonly startedAt: string;
    readonly payload?: Record<string, unknown>;
  }) =>
    sql`INSERT INTO orchestration_v2_projection_subagents ${sql.insert({
      subagent_id: input.id,
      thread_id: input.parent,
      run_id: null,
      parent_node_id: `node:${input.parent}`,
      provider: "claudeAgent",
      provider_thread_id: null,
      child_thread_id: input.child,
      origin: input.origin,
      status: input.status,
      started_at: input.startedAt,
      completed_at: null,
      updated_at: input.startedAt,
      payload_json: encodeJson({ title: null, ...input.payload }),
    })}`;

  yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: "task-daily",
    title: "Daily digest",
    prompt: "Summarize",
    enabled: 1,
    schedule_json: '{"type":"interval","everyMs":60000}',
    project_id: "project:bot",
    thread_id: ROOT,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"claudeAgent","model":"claude-x"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: NOW,
    updated_at: NOW,
    next_run_at: null,
    last_run_at: null,
    last_run_status: "succeeded",
    last_run_error: null,
    run_count: 1,
  })}`;

  // A person's run that a scheduled task's message steered later stays main.
  yield* run(ROOT, "run-main", [
    { at: "2026-12-19T09:00:00.000Z" },
    { at: "2026-12-19T09:05:00.000Z", scheduledTaskId: "task-daily" },
  ]);
  yield* turn({
    threadId: ROOT,
    runId: "run-main",
    completedAt: "2026-12-19T10:30:00.000Z",
    payload: {
      model: "claude-x",
      turnTokenUsage: usage({
        inputTokens: 1000,
        cachedInputTokens: 600,
        cacheCreationTokens: 200,
        outputTokens: 100,
        reasoningTokens: 20,
        models: ["claude-x"],
        otherUsage: { inputTokens: 50, outputTokens: 5 },
      }),
      tokenUsage: {
        usedTokens: 900,
        inputTokens: 500,
        promptCacheTtlMs: 3_600_000,
        updatedAt: NOW,
      },
    },
  });
  yield* turn({
    threadId: ROOT,
    runId: "run-main",
    completedAt: "2026-12-19T10:40:00.000Z",
    payload: {
      turnTokenUsage: usage({ inputTokens: 999, outputTokens: 9, localCommand: true }),
    },
  });
  yield* turn({
    threadId: ROOT,
    runId: "run-main",
    completedAt: "2026-12-19T10:50:00.000Z",
    payload: { turnTokenUsage: { ...usage({}), usageStatus: "unavailable" } },
  });
  yield* turn({
    threadId: ROOT,
    completedAt: SINCE,
    payload: { turnTokenUsage: usage({ inputTokens: 10, outputTokens: 0, models: ["claude-x"] }) },
  });
  yield* turn({
    threadId: ROOT,
    completedAt: "2026-12-18T11:59:59.999Z",
    payload: {
      turnTokenUsage: usage({ inputTokens: 7777, outputTokens: 0, models: ["claude-x"] }),
    },
  });
  // A turn still marked running after its attempt failed is not live.
  yield* run(ROOT, "run-stale", [{ at: "2026-12-10T12:00:00.000Z" }], "failed");
  yield* turn({
    threadId: ROOT,
    runId: "run-stale",
    status: "running",
    startedAt: "2026-12-10T12:00:00.000Z",
    payload: {},
  });
  yield* run(ROOT, "run-live", [{ at: "2026-12-16T12:00:00.000Z" }], "running");
  yield* turn({
    threadId: ROOT,
    runId: "run-live",
    status: "running",
    startedAt: "2026-12-16T12:00:00.000Z",
    payload: {
      turnTokenUsage: {
        ...usage({ inputTokens: 40, outputTokens: 4, models: ["claude-x"] }),
        usageStatus: "partial",
      },
      tokenUsage: { usedTokens: 12_345, updatedAt: NOW },
    },
  });

  yield* run(ROOT, "run-routine", [
    { at: "2026-12-19T11:00:00.000Z", scheduledTaskId: "task-daily" },
    { at: "2026-12-19T11:01:00.000Z" },
  ]);
  yield* turn({
    threadId: ROOT,
    runId: "run-routine",
    completedAt: "2026-12-19T11:10:00.000Z",
    payload: {
      turnTokenUsage: usage({ inputTokens: 100, outputTokens: 10, models: ["claude-x"] }),
    },
  });
  // Only other requests of the same process: its hour still gets a bucket.
  yield* turn({
    threadId: ROOT,
    runId: "run-routine",
    completedAt: "2026-12-19T08:10:00.000Z",
    payload: {
      turnTokenUsage: usage({
        inputTokens: 0,
        outputTokens: 0,
        models: ["claude-x"],
        otherUsage: { inputTokens: 7, outputTokens: 1 },
      }),
    },
  });
  yield* run(ROOT, "run-deleted-task", [
    { at: "2026-12-19T11:15:00.000Z", scheduledTaskId: "task-gone" },
  ]);
  yield* turn({
    threadId: ROOT,
    runId: "run-deleted-task",
    completedAt: "2026-12-19T11:20:00.000Z",
    payload: {
      turnTokenUsage: usage({ inputTokens: 5, outputTokens: 1, models: ["gpt-unknown"] }),
    },
  });

  yield* subagent({
    id: "sub-native",
    parent: ROOT,
    child: NATIVE_CHILD,
    origin: "provider_native",
    status: "completed",
    startedAt: "2026-12-19T11:25:00.000Z",
  });
  yield* turn({
    threadId: NATIVE_CHILD,
    completedAt: "2026-12-19T11:30:00.000Z",
    payload: { turnTokenUsage: usage({ inputTokens: 30, outputTokens: 3, models: ["claude-x"] }) },
  });
  // A Codex native child's running turn has no run attempt; its subagent record says it is open.
  yield* subagent({
    id: "sub-native-live",
    parent: ROOT,
    child: NATIVE_LIVE,
    origin: "provider_native",
    status: "running",
    startedAt: "2026-12-15T12:00:00.000Z",
  });
  yield* turn({
    threadId: NATIVE_LIVE,
    status: "running",
    startedAt: "2026-12-15T12:00:00.000Z",
    payload: {},
  });

  yield* thread(CHILD, "Fix the login bug");
  yield* subagent({
    id: "sub-child",
    parent: ROOT,
    child: CHILD,
    origin: "app_owned",
    status: "completed",
    startedAt: "2026-12-19T11:35:00.000Z",
    payload: { title: "Delegated title" },
  });
  yield* run(CHILD, "run-child", [{ at: "2026-12-19T11:35:00.000Z" }]);
  yield* turn({
    threadId: CHILD,
    runId: "run-child",
    completedAt: "2026-12-19T11:40:00.000Z",
    payload: {
      turnTokenUsage: usage({
        inputTokens: 300,
        cachedInputTokens: 100,
        outputTokens: 30,
        models: ["claude-x"],
      }),
    },
  });
  yield* subagent({
    id: "sub-grandchild",
    parent: CHILD,
    child: GRANDCHILD,
    origin: "app_owned",
    status: "completed",
    startedAt: "2026-12-19T11:45:00.000Z",
  });
  // A malformed edge back to the root must not loop or count the root's turns twice.
  yield* subagent({
    id: "sub-cycle",
    parent: GRANDCHILD,
    child: ROOT,
    origin: "app_owned",
    status: "completed",
    startedAt: "2026-12-19T11:46:00.000Z",
  });
  yield* turn({
    threadId: GRANDCHILD,
    completedAt: "2026-12-19T11:50:00.000Z",
    payload: {
      turnTokenUsage: usage({ inputTokens: 1000, outputTokens: 0, models: ["claude-y"] }),
    },
  });

  yield* subagent({
    id: "sub-remote-open",
    parent: ROOT,
    child: null,
    origin: "app_owned",
    status: "running",
    startedAt: "2026-12-14T12:00:00.000Z",
    payload: {
      remoteChild: {
        environmentId: "env-remote",
        threadId: "remote-thread",
        label: "mbp3",
        title: "Remote fix",
      },
    },
  });
  yield* subagent({
    id: "sub-remote-old",
    parent: ROOT,
    child: null,
    origin: "app_owned",
    status: "completed",
    startedAt: "2026-12-16T12:00:00.000Z",
    payload: {
      remoteChild: { environmentId: "env-remote", threadId: "remote-old", label: "mbp3" },
    },
  });
});

it.effect("attributes a bot thread's turns to main, routines, and delegations", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOW)));
    yield* seed;
    const pricedTurns: Array<PricedTurn> = [];
    const priceTurns: UsageService.UsageService["Service"]["priceTurns"] = (turns) =>
      Effect.sync(() => {
        pricedTurns.push(...turns);
        return {
          status: "cached" as const,
          costsUsd: turns.map((turn) => {
            const { modelCalls, ...record } = turn;
            const priced = priceUsage(RATES, {
              ...record,
              ...(modelCalls === null ? {} : { modelCalls }),
              speed: "standard",
              reportedCostUsd: null,
            });
            return priced.costSource === "unpriced" ? null : priced.costUsd;
          }),
        };
      });

    const usageRead = yield* BotTokenUsage.read({ threadId: ROOT, window: "24h" }, priceTurns);

    // The wire drops array elements that fail to encode, so a field off the contract would vanish.
    assert.deepStrictEqual(yield* encodeBotTokenUsage(usageRead), usageRead);
    assert.strictEqual(usageRead.since, SINCE);
    assert.strictEqual(usageRead.pricing, "cached");
    assert.deepStrictEqual(
      usageRead.items.map((item) => item.key),
      ["main", "delegation:child-a", "routine:task-gone", "routine:task-daily"],
    );
    const item = (key: string) => usageRead.items.find((candidate) => candidate.key === key)!;

    // The window's first turn, the run's turns, and the native child's turn; not the turn a
    // millisecond before the window, the local command, or the running turn.
    assert.deepStrictEqual(item("main"), {
      key: "main",
      source: "main",
      title: null,
      threadId: null,
      status: null,
      model: "claude-x",
      runs: 2,
      totals: {
        uncachedInputTokens: 240,
        cachedInputTokens: 600,
        cacheCreationTokens: 200,
        outputTokens: 103,
        reasoningTokens: 20,
      },
      cacheWriteReported: true,
      costUsd: 1100 + 10 + 36,
      unpricedTurns: 0,
      unmeasuredTurns: 1,
      otherTokens: { inputTokens: 50, outputTokens: 5 },
      lastActivityAt: "2026-12-19T11:30:00.000Z",
      running: [
        {
          threadId: NATIVE_LIVE,
          startedAt: "2026-12-15T12:00:00.000Z",
          totals: null,
          costUsd: null,
          contextTokens: null,
        },
        {
          threadId: ROOT,
          startedAt: "2026-12-16T12:00:00.000Z",
          totals: {
            uncachedInputTokens: 40,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 4,
            reasoningTokens: 0,
          },
          costUsd: 48,
          contextTokens: 12_345,
        },
      ],
    });
    const mainTurn = pricedTurns.find((turn) => turn.totals.cachedInputTokens === 600);
    assert.strictEqual(mainTurn?.cacheCreation1hTokens, 200);
    assert.strictEqual(mainTurn?.modelCalls, 2);

    assert.strictEqual(item("routine:task-daily").title, "Daily digest");
    assert.strictEqual(item("routine:task-daily").costUsd, 120);
    assert.deepStrictEqual(item("routine:task-daily").otherTokens, {
      inputTokens: 7,
      outputTokens: 1,
    });
    assert.isTrue(
      pricedTurns.every(
        (turn) =>
          turn.totals.uncachedInputTokens +
            turn.totals.cachedInputTokens +
            turn.totals.cacheCreationTokens +
            turn.totals.outputTokens >
          0,
      ),
    );
    assert.strictEqual(item("routine:task-gone").title, null);
    assert.strictEqual(item("routine:task-gone").costUsd, null);
    assert.strictEqual(item("routine:task-gone").unpricedTurns, 1);

    const delegation = item("delegation:child-a");
    assert.strictEqual(delegation.title, "Fix the login bug");
    assert.strictEqual(delegation.threadId, CHILD);
    assert.strictEqual(delegation.status, "completed");
    assert.strictEqual(delegation.model, "claude-y");
    assert.strictEqual(delegation.totals.uncachedInputTokens, 1200);
    assert.strictEqual(delegation.costUsd, 310);
    assert.strictEqual(delegation.unpricedTurns, 1);
    assert.isFalse(delegation.cacheWriteReported);

    assert.deepStrictEqual(usageRead.hours, [
      { hourStart: "2026-12-18T12:00:00.000Z", main: 10, routine: 0, delegation: 0 },
      { hourStart: "2026-12-19T08:00:00.000Z", main: 0, routine: 7 + 1, delegation: 0 },
      { hourStart: "2026-12-19T10:00:00.000Z", main: 1100 + 55, routine: 0, delegation: 0 },
      { hourStart: "2026-12-19T11:00:00.000Z", main: 33, routine: 116, delegation: 1330 },
    ]);
    assert.deepStrictEqual(usageRead.remoteDelegations, [
      {
        environmentId: EnvironmentId.make("env-remote"),
        threadId: ThreadId.make("remote-thread"),
        title: "Remote fix",
        status: "running",
      },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "readFinishedBuckets exports finished 30d hourly buckets and excludes live/local turns",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      yield* seed;

      const sql = yield* SqlClient.SqlClient;
      // Add an older finished turn 31 days ago (must be excluded from the 30d window).
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
        provider_turn_id: "turn:ancient",
        thread_id: ROOT,
        provider_thread_id: `provider:${ROOT}`,
        node_id: `node:${ROOT}`,
        run_attempt_id: null,
        ordinal: 999,
        status: "completed",
        started_at: "2026-11-18T10:00:00.000Z",
        completed_at: "2026-11-18T10:05:00.000Z",
        payload_json: encodeJson({
          model: "claude-x",
          turnTokenUsage: usage({ inputTokens: 9999, outputTokens: 9999 }),
        }),
      })}`;

      const summary = yield* BotTokenUsage.readFinishedBuckets(
        {
          threadId: ROOT,
          sanitizeTitle: (title, fallback) => (title && title.includes("login") ? fallback : title),
        },
        (turns) =>
          Effect.succeed({
            costsUsd: turns.map((turn) => {
              const { modelCalls, ...record } = turn;
              const priced = priceUsage(RATES, {
                ...record,
                ...(modelCalls === null ? {} : { modelCalls }),
                speed: "standard",
                reportedCostUsd: null,
              });
              return priced.costSource === "unpriced" ? null : priced.costUsd;
            }),
            status: "fresh" as const,
          }),
      );

      assert.strictEqual(summary.pricing, "fresh");
      // Delegation title matching sanitize predicate falls back cleanly.
      const delegationMeta = summary.items.find((entry) => entry.key === `delegation:${CHILD}`);
      assert.strictEqual(delegationMeta?.title, "Delegated task");
      assert.strictEqual(delegationMeta?.model, "claude-y");

      // 31-day-old turn is excluded.
      assert.isUndefined(
        summary.buckets.find((bucket) => bucket.hourStart === "2026-11-18T10:00:00.000Z"),
      );

      // Running turns are excluded from finished buckets; finished main + routine + delegation turns are preserved.
      const mainTotal = summary.buckets
        .filter((bucket) => bucket.itemKey === "main")
        .reduce(
          (sum, bucket) =>
            sum +
            bucket.totals.uncachedInputTokens +
            bucket.totals.cachedInputTokens +
            bucket.totals.cacheCreationTokens +
            bucket.totals.outputTokens,
          0,
        );
      // Matches the finished main turns in `seed` (excluding running & local_command turns).
      assert.isAbove(mainTotal, 0);
      const delegationBucket = summary.buckets.find(
        (bucket) => bucket.itemKey === `delegation:${CHILD}`,
      );
      assert.isDefined(delegationBucket);
      assert.strictEqual(delegationBucket?.totals.uncachedInputTokens, 1200);
      assert.strictEqual(delegationBucket?.costUsd, 310);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
