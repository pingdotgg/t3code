import { assert, it } from "@effect/vitest";
import { ThreadId, TreeUsageSummary } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TreeObservatoryService from "./TreeObservatoryService.ts";

const makeTestLayer = () =>
  TreeObservatoryService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const NOW = "2026-11-28T12:00:00.000Z";
const decodeTreeUsageSummary = Schema.decodeUnknownSync(TreeUsageSummary);

const insertThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly rootThreadId: string;
    readonly parentThreadId: string | null;
    readonly relationshipToParent: string | null;
    readonly providerInstanceId: string;
    readonly defaultProvider?: string;
    readonly model?: string;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id,
      project_id,
      title,
      default_provider,
      provider_instance_id,
      runtime_mode,
      interaction_mode,
      active_provider_thread_id,
      created_at,
      updated_at,
      archived_at,
      deleted_at,
      payload_json
    ) VALUES (
      ${input.threadId},
      'project-1',
      ${input.threadId},
      ${input.defaultProvider ?? "claudeAgent"},
      ${input.providerInstanceId},
      'full-access',
      'default',
      ${`pt-${input.threadId}`},
      ${NOW},
      ${NOW},
      NULL,
      NULL,
      ${JSON.stringify({
        id: input.threadId,
        providerInstanceId: input.providerInstanceId,
        modelSelection: {
          provider: input.defaultProvider ?? "claudeAgent",
          model: input.model ?? "claude-sonnet-4-6",
        },
        lineage: {
          rootThreadId: input.rootThreadId,
          parentThreadId: input.parentThreadId,
          relationshipToParent: input.relationshipToParent,
        },
      })}
    )
  `;

const insertProviderThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly providerThreadId: string;
    readonly threadId: string;
    readonly providerInstanceId: string;
    readonly model?: string;
    readonly contextCostUsd?: number;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id,
      thread_id,
      owner_node_id,
      provider,
      driver,
      provider_instance_id,
      provider_session_id,
      status,
      first_run_ordinal,
      last_run_ordinal,
      updated_at,
      payload_json
    ) VALUES (
      ${input.providerThreadId},
      ${input.threadId},
      NULL,
      'claudeAgent',
      'claudeAgent',
      ${input.providerInstanceId},
      NULL,
      'idle',
      1,
      1,
      ${NOW},
      ${JSON.stringify({
        id: input.providerThreadId,
        providerInstanceId: input.providerInstanceId,
        nativeMetadata: input.model
          ? { modelSelection: { provider: "claudeAgent", model: input.model } }
          : null,
        contextUsage:
          input.contextCostUsd !== undefined
            ? {
                usedTokens: 0,
                cost: { amount: input.contextCostUsd, currency: "USD" },
              }
            : null,
      })}
    )
  `;

const insertProviderTurn = (
  sql: SqlClient.SqlClient,
  input: {
    readonly providerTurnId: string;
    readonly threadId: string;
    readonly providerThreadId: string;
    readonly ordinal: number;
    readonly payload: Record<string, unknown>;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id,
      thread_id,
      provider_thread_id,
      node_id,
      run_attempt_id,
      ordinal,
      status,
      started_at,
      completed_at,
      payload_json
    ) VALUES (
      ${input.providerTurnId},
      ${input.threadId},
      ${input.providerThreadId},
      ${`node-${input.providerTurnId}`},
      NULL,
      ${input.ordinal},
      'completed',
      ${NOW},
      ${NOW},
      ${JSON.stringify(input.payload)}
    )
  `;

const insertRun = (
  sql: SqlClient.SqlClient,
  input: {
    readonly runId: string;
    readonly threadId: string;
    readonly ordinal: number;
    readonly status: string;
    readonly startedAt: string | null;
    readonly restartContinuationOfRunId?: string;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id,
      thread_id,
      ordinal,
      provider,
      provider_instance_id,
      provider_thread_id,
      status,
      requested_at,
      completed_at,
      payload_json
    ) VALUES (
      ${input.runId},
      ${input.threadId},
      ${input.ordinal},
      'claudeAgent',
      'claude-main',
      ${`pt-${input.threadId}`},
      ${input.status},
      ${NOW},
      ${input.status === "running" ? null : NOW},
      ${JSON.stringify({
        id: input.runId,
        threadId: input.threadId,
        ordinal: input.ordinal,
        status: input.status,
        startedAt: input.startedAt,
        ...(input.restartContinuationOfRunId !== undefined
          ? { restartContinuationOfRunId: input.restartContinuationOfRunId }
          : {}),
      })}
    )
  `;

const insertErrorTurnItem = (
  sql: SqlClient.SqlClient,
  input: {
    readonly turnItemId: string;
    readonly threadId: string;
    readonly runId: string;
    readonly ordinal: number;
    readonly failureClass: string;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id,
      thread_id,
      run_id,
      node_id,
      provider_thread_id,
      provider_turn_id,
      parent_item_id,
      ordinal,
      type,
      status,
      updated_at,
      payload_json
    ) VALUES (
      ${input.turnItemId},
      ${input.threadId},
      ${input.runId},
      NULL,
      ${`pt-${input.threadId}`},
      NULL,
      NULL,
      ${input.ordinal},
      'error',
      'failed',
      ${NOW},
      ${JSON.stringify({
        id: input.turnItemId,
        type: "error",
        status: "failed",
        failure: {
          class: input.failureClass,
          message: `Failed with ${input.failureClass}`,
          code: null,
          retryable: null,
        },
      })}
    )
  `;

it.effect(
  "rolls up uncached vs cached tokens, costs, and all 8 derived run outcomes across root + subagents",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const observatory = yield* TreeObservatoryService.TreeObservatoryService;

      const rootId = ThreadId.make("thread-root");
      const sub1Id = ThreadId.make("thread-sub-1");
      const sub2Id = ThreadId.make("thread-sub-2");
      const otherId = ThreadId.make("thread-other");

      yield* insertThread(sql, {
        threadId: rootId,
        rootThreadId: rootId,
        parentThreadId: null,
        relationshipToParent: null,
        providerInstanceId: "claude-main",
        model: "claude-opus-5-6",
      });
      yield* insertThread(sql, {
        threadId: sub1Id,
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "subagent",
        providerInstanceId: "claude-sub-1",
        model: "claude-haiku-4-5",
      });
      yield* insertThread(sql, {
        threadId: sub2Id,
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "subagent",
        providerInstanceId: "claude-sub-2",
        model: "custom-unlisted-model",
      });
      yield* insertThread(sql, {
        threadId: otherId,
        rootThreadId: otherId,
        parentThreadId: null,
        relationshipToParent: null,
        providerInstanceId: "claude-main",
        model: "claude-sonnet-4-6",
      });

      yield* insertProviderThread(sql, {
        providerThreadId: `pt-${rootId}`,
        threadId: rootId,
        providerInstanceId: "claude-main",
        model: "claude-opus-5-6",
      });
      yield* insertProviderThread(sql, {
        providerThreadId: `pt-${sub1Id}`,
        threadId: sub1Id,
        providerInstanceId: "claude-sub-1",
        model: "claude-haiku-4-5",
      });
      yield* insertProviderThread(sql, {
        providerThreadId: `pt-${sub2Id}`,
        threadId: sub2Id,
        providerInstanceId: "claude-sub-2",
        model: "custom-unlisted-model",
      });
      yield* insertProviderThread(sql, {
        providerThreadId: `pt-${otherId}`,
        threadId: otherId,
        providerInstanceId: "claude-main",
        model: "claude-sonnet-4-6",
      });

      // Root turn 1: 97% cached (97k of 100k input), subscription zero-cost turn
      yield* insertProviderTurn(sql, {
        providerTurnId: "turn-root-1",
        threadId: rootId,
        providerThreadId: `pt-${rootId}`,
        ordinal: 1,
        payload: {
          id: "turn-root-1",
          model: "claude-opus-5-6",
          reportedCostUsd: 0,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 100_000,
            cachedInputTokens: 97_000,
            cacheCreationTokens: 1_000,
            outputTokens: 2_000,
            reasoningTokens: 400,
            hasSubagents: true,
          },
        },
      });
      // Root turn 2: 97% cached (48.5k of 50k input), API-reported cost
      yield* insertProviderTurn(sql, {
        providerTurnId: "turn-root-2",
        threadId: rootId,
        providerThreadId: `pt-${rootId}`,
        ordinal: 2,
        payload: {
          id: "turn-root-2",
          model: "claude-opus-5-6",
          reportedCostUsd: 0.12,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 50_000,
            cachedInputTokens: 48_500,
            cacheCreationTokens: 0,
            outputTokens: 1_000,
            reasoningTokens: 0,
            hasSubagents: false,
          },
        },
      });
      // Subagent 1 turn 1: 97% cached (38.8k of 40k input), subscription zero-cost turn
      yield* insertProviderTurn(sql, {
        providerTurnId: "turn-sub1-1",
        threadId: sub1Id,
        providerThreadId: `pt-${sub1Id}`,
        ordinal: 1,
        payload: {
          id: "turn-sub1-1",
          model: "claude-haiku-4-5",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 40_000,
            cachedInputTokens: 38_800,
            cacheCreationTokens: 500,
            outputTokens: 800,
            reasoningTokens: 100,
            hasSubagents: false,
          },
        },
      });
      // Subagent 2 turn 1: 97% cached (9.7k of 10k input), unlisted model -> falls back to reportedCostUsd
      yield* insertProviderTurn(sql, {
        providerTurnId: "turn-sub2-1",
        threadId: sub2Id,
        providerThreadId: `pt-${sub2Id}`,
        ordinal: 1,
        payload: {
          id: "turn-sub2-1",
          model: "custom-unlisted-model",
          reportedCostUsd: 0.05,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 10_000,
            cachedInputTokens: 9_700,
            cacheCreationTokens: 0,
            outputTokens: 500,
            reasoningTokens: 0,
            hasSubagents: false,
          },
        },
      });
      // Unrelated thread turn: must not contaminate root tree rollup
      yield* insertProviderTurn(sql, {
        providerTurnId: "turn-other-1",
        threadId: otherId,
        providerThreadId: `pt-${otherId}`,
        ordinal: 1,
        payload: {
          id: "turn-other-1",
          model: "claude-sonnet-4-6",
          reportedCostUsd: 99,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 999_000,
            cachedInputTokens: 0,
            outputTokens: 999_000,
            hasSubagents: false,
          },
        },
      });

      // Seed runs covering all 8 terminal outcomes across the tree
      yield* insertRun(sql, {
        runId: "run-root-completed",
        threadId: rootId,
        ordinal: 1,
        status: "completed",
        startedAt: NOW,
      });
      yield* insertRun(sql, {
        runId: "run-root-usage-limit",
        threadId: rootId,
        ordinal: 2,
        status: "failed",
        startedAt: NOW,
      });
      yield* insertErrorTurnItem(sql, {
        turnItemId: "err-usage-limit",
        threadId: rootId,
        runId: "run-root-usage-limit",
        ordinal: 1,
        failureClass: "usage_limit",
      });
      yield* insertRun(sql, {
        runId: "run-root-provider-error",
        threadId: rootId,
        ordinal: 3,
        status: "failed",
        startedAt: NOW,
      });
      yield* insertErrorTurnItem(sql, {
        turnItemId: "err-provider-error",
        threadId: rootId,
        runId: "run-root-provider-error",
        ordinal: 1,
        failureClass: "provider_error",
      });
      yield* insertRun(sql, {
        runId: "run-root-transport-error",
        threadId: rootId,
        ordinal: 4,
        status: "failed",
        startedAt: NOW,
      });
      yield* insertErrorTurnItem(sql, {
        turnItemId: "err-transport-error",
        threadId: rootId,
        runId: "run-root-transport-error",
        ordinal: 1,
        failureClass: "transport_error",
      });

      // Subagent 1: restart_interrupted (continued by run-sub1-continued) + never_started_cancelled
      yield* insertRun(sql, {
        runId: "run-sub1-restarted",
        threadId: sub1Id,
        ordinal: 1,
        status: "cancelled",
        startedAt: NOW,
      });
      yield* insertRun(sql, {
        runId: "run-sub1-continued",
        threadId: sub1Id,
        ordinal: 2,
        status: "completed",
        startedAt: NOW,
        restartContinuationOfRunId: "run-sub1-restarted",
      });
      yield* insertRun(sql, {
        runId: "run-sub1-never-started",
        threadId: sub1Id,
        ordinal: 3,
        status: "cancelled",
        startedAt: null,
      });

      // Subagent 2: user_interrupted + user_cancelled
      yield* insertRun(sql, {
        runId: "run-sub2-interrupted",
        threadId: sub2Id,
        ordinal: 1,
        status: "interrupted",
        startedAt: NOW,
      });
      yield* insertRun(sql, {
        runId: "run-sub2-cancelled",
        threadId: sub2Id,
        ordinal: 2,
        status: "cancelled",
        startedAt: NOW,
      });

      // Unrelated thread run: must not leak into outcomes
      yield* insertRun(sql, {
        runId: "run-other-completed",
        threadId: otherId,
        ordinal: 1,
        status: "completed",
        startedAt: NOW,
      });

      const summary = yield* observatory.getTreeSummary(rootId);
      const decoded = decodeTreeUsageSummary(summary);

      assert.equal(decoded.rootThreadId, rootId);
      assert.equal(decoded.totals.completeTurns, 4);
      assert.equal(decoded.threadCount, 3);
      assert.equal(decoded.subagentCount, 2);

      // Exact uncached vs cached separation (97% cached across all turns)
      assert.equal(decoded.totals.uncachedInputTokens, 4_500);
      assert.equal(decoded.totals.cachedInputTokens, 194_000);
      assert.equal(decoded.totals.cacheCreationTokens, 1_500);
      assert.equal(decoded.totals.outputTokens, 4_300);
      assert.equal(decoded.totals.reasoningTokens, 500);
      assert.equal(decoded.totals.totalTokens, 4_500 + 194_000 + 1_500 + 4_300);
      assert.equal(decoded.totals.subscriptionZeroCostTurns, 2);
      assert.closeTo(decoded.totals.reportedCostUsd, 0.17, 1e-9);
      assert.closeTo(decoded.totals.estimatedCostUsd, 0.251605, 1e-9);
      assert.isAbove(decoded.totals.estimatedCostUsd, decoded.totals.reportedCostUsd);

      // Subagent rollup excludes root
      assert.equal(decoded.subagentTotals.uncachedInputTokens, 1_000);
      assert.equal(decoded.subagentTotals.cachedInputTokens, 48_500);
      assert.equal(decoded.subagentTotals.cacheCreationTokens, 500);
      assert.equal(decoded.subagentTotals.outputTokens, 1_300);
      assert.equal(decoded.subagentTotals.reasoningTokens, 100);
      assert.equal(decoded.subagentTotals.totalTokens, 1_000 + 48_500 + 500 + 1_300);
      assert.equal(decoded.subagentTotals.subscriptionZeroCostTurns, 1);
      assert.closeTo(decoded.subagentTotals.reportedCostUsd, 0.05, 1e-9);
      assert.closeTo(decoded.subagentTotals.estimatedCostUsd, 0.059205, 1e-9);

      // Unlisted model falls back to reportedCostUsd when > 0
      const sub2 = decoded.children.find((child) => child.threadId === sub2Id);
      assert.isDefined(sub2);
      assert.closeTo(sub2.tokens.reportedCostUsd, 0.05, 1e-9);
      assert.closeTo(sub2.tokens.estimatedCostUsd, 0.05, 1e-9);
      assert.equal(sub2.tokens.uncachedInputTokens, 300);
      assert.equal(sub2.tokens.cachedInputTokens, 9_700);

      // All 8 derived outcomes accounted for
      assert.deepEqual(decoded.outcomes, {
        completed: 2,
        usage_limit: 1,
        provider_error: 1,
        transport_error: 1,
        restart_interrupted: 1,
        never_started_cancelled: 1,
        user_interrupted: 1,
        user_cancelled: 1,
      });
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("handles missing root threads, legacy tokenUsage, clamping, and in_progress runs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const observatory = yield* TreeObservatoryService.TreeObservatoryService;

    const missing = yield* observatory.getTreeSummary(ThreadId.make("thread-does-not-exist"));
    assert.equal(missing.threadCount, 0);
    assert.equal(missing.subagentCount, 0);
    assert.equal(missing.totals.totalTokens, 0);
    assert.deepEqual(missing.outcomes, {});
    assert.deepEqual(missing.children, []);

    const rootId = ThreadId.make("thread-edge");
    yield* insertThread(sql, {
      threadId: rootId,
      rootThreadId: rootId,
      parentThreadId: null,
      relationshipToParent: null,
      providerInstanceId: "codex-main",
      defaultProvider: "codex",
      model: "gpt-5",
    });
    yield* insertProviderThread(sql, {
      providerThreadId: `pt-${rootId}`,
      threadId: rootId,
      providerInstanceId: "codex-main",
      model: "gpt-5",
      contextCostUsd: 0.25,
    });
    // A legacy context snapshot has no additive turn counters.
    yield* insertProviderTurn(sql, {
      providerTurnId: "turn-edge-1",
      threadId: rootId,
      providerThreadId: `pt-${rootId}`,
      ordinal: 1,
      payload: {
        id: "turn-edge-1",
        tokenUsage: {
          usedTokens: 5_000,
          inputTokens: 1_000,
          cachedInputTokens: 1_500,
          outputTokens: 250,
          reasoningOutputTokens: 50,
          updatedAt: NOW,
        },
      },
    });
    yield* insertRun(sql, {
      runId: "run-edge-active",
      threadId: rootId,
      ordinal: 1,
      status: "running",
      startedAt: NOW,
    });
    yield* insertRun(sql, {
      runId: "run-edge-failed-default",
      threadId: rootId,
      ordinal: 2,
      status: "failed",
      startedAt: NOW,
    });

    const summary = yield* observatory.getTreeSummary(rootId);
    assert.equal(summary.totals.uncachedInputTokens, 0);
    assert.equal(summary.totals.cachedInputTokens, 0);
    assert.equal(summary.totals.outputTokens, 0);
    assert.equal(summary.totals.reasoningTokens, 0);
    assert.equal(summary.totals.totalTokens, 0);
    assert.equal(summary.totals.unmeteredTurns, 1);
    assert.closeTo(summary.totals.reportedCostUsd, 0.25, 1e-9);
    assert.deepEqual(summary.outcomes, {
      in_progress: 1,
      provider_error: 1,
    });
  }).pipe(Effect.provide(makeTestLayer())),
);
