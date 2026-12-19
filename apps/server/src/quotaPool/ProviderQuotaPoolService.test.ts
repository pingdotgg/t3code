import { assert, it } from "@effect/vitest";
import {
  DEFAULT_ACCOUNT_ROTATION_CONFIG,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderQuotaPools,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderQuotaPoolService from "./ProviderQuotaPoolService.ts";

const NOW = "2026-11-28T12:00:00.000Z";
const BASE_NOW_MS = Date.parse(NOW);
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const makeTestLayer = (
  providerQuotaPools: ProviderQuotaPools = {},
  extraSettings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  ProviderQuotaPoolService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        ServerSettings.layerTest({ providerQuotaPools, ...extraSettings }),
      ),
    ),
  );

const insertTurnItem = (
  sql: SqlClient.SqlClient,
  input: {
    readonly turnItemId: string;
    readonly threadId: string;
    readonly runId: string;
    readonly ordinal: number;
    readonly type: string;
    readonly status: string;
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
      NULL,
      NULL,
      NULL,
      ${input.ordinal},
      ${input.type},
      ${input.status},
      ${NOW},
      ${JSON.stringify({ id: input.turnItemId, type: input.type, status: input.status })}
    )
  `;

it.effect("skips cooled-down instances and balances load across healthy pool instances", () =>
  Effect.gen(function* () {
    const pool = yield* ProviderQuotaPoolService.ProviderQuotaPoolService;
    const claudeA = ProviderInstanceId.make("claude-a");
    const claudeB = ProviderInstanceId.make("claude-b");
    const claudeC = ProviderInstanceId.make("claude-c");

    // Round-robin tiebreak when all healthy instances have 0 active runs
    const first = yield* pool.selectInstanceForDelegation({
      provider: CLAUDE_DRIVER,
      nowMs: BASE_NOW_MS,
    });
    const second = yield* pool.selectInstanceForDelegation({
      provider: CLAUDE_DRIVER,
      nowMs: BASE_NOW_MS,
    });
    const third = yield* pool.selectInstanceForDelegation({
      provider: CLAUDE_DRIVER,
      nowMs: BASE_NOW_MS,
    });
    assert.deepEqual([first, second, third], [claudeA, claudeB, claudeC]);

    // Active run count beats round-robin order
    yield* pool.recordRunStarted(claudeA);
    yield* pool.recordRunStarted(claudeC);
    const leastLoaded = yield* pool.selectInstanceForDelegation({
      provider: CLAUDE_DRIVER,
      nowMs: BASE_NOW_MS,
    });
    assert.equal(leastLoaded, claudeB);
    yield* pool.recordRunEnded(claudeA);
    yield* pool.recordRunEnded(claudeC);

    // Preferred instance wins when healthy, but is skipped while in cooldown
    const preferred = yield* pool.selectInstanceForDelegation({
      provider: CLAUDE_DRIVER,
      preferredInstanceId: claudeA,
      nowMs: BASE_NOW_MS,
    });
    assert.equal(preferred, claudeA);

    const resetAtIso = DateTime.formatIso(DateTime.makeUnsafe(BASE_NOW_MS + 10 * 60_000));
    yield* pool.recordUsageLimit({
      instanceId: claudeA,
      resetAtIso,
      nowMs: BASE_NOW_MS,
    });
    assert.equal(yield* pool.isInCooldown(claudeA, BASE_NOW_MS + 5 * 60_000), true);
    assert.equal(yield* pool.isInCooldown(claudeA, BASE_NOW_MS + 10 * 60_000), false);

    const rerouted = yield* pool.selectInstanceForDelegation({
      provider: CLAUDE_DRIVER,
      preferredInstanceId: claudeA,
      nowMs: BASE_NOW_MS + 1_000,
    });
    assert.notEqual(rerouted, claudeA);
    assert.include([claudeB, claudeC], rerouted);
  }).pipe(
    Effect.provide(
      makeTestLayer({
        [CLAUDE_DRIVER]: {
          enabled: true,
          instanceIds: [
            ProviderInstanceId.make("claude-a"),
            ProviderInstanceId.make("claude-b"),
            ProviderInstanceId.make("claude-c"),
          ],
          autoFailoverBeforeSideEffects: true,
          cooldownFallbackMs: 15 * 60_000,
        },
      }),
    ),
  ),
);

it.effect("auto-fails over on usage_limit when zero side-effecting tools ran", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const pool = yield* ProviderQuotaPoolService.ProviderQuotaPoolService;
    const claudeA = ProviderInstanceId.make("claude-a");
    const claudeB = ProviderInstanceId.make("claude-b");

    // Non-side-effecting items + a failed command_execution (not completed or running)
    yield* insertTurnItem(sql, {
      turnItemId: "item-user",
      threadId: "thread-1",
      runId: "run-clean",
      ordinal: 1,
      type: "user_message",
      status: "completed",
    });
    yield* insertTurnItem(sql, {
      turnItemId: "item-search",
      threadId: "thread-1",
      runId: "run-clean",
      ordinal: 2,
      type: "web_search",
      status: "completed",
    });
    yield* insertTurnItem(sql, {
      turnItemId: "item-failed-cmd",
      threadId: "thread-1",
      runId: "run-clean",
      ordinal: 3,
      type: "command_execution",
      status: "failed",
    });

    assert.equal(yield* pool.hasExecutedSideEffects("run-clean"), false);

    const decision = yield* pool.selectFailoverInstance({
      provider: CLAUDE_DRIVER,
      failedInstanceId: claudeA,
      failedRunId: "run-clean",
      nowMs: BASE_NOW_MS,
    });
    assert.deepEqual(decision, {
      action: "failover",
      targetInstanceId: claudeB,
    });
    assert.equal(yield* pool.isInCooldown(claudeA, BASE_NOW_MS + 1_000), true);
  }).pipe(
    Effect.provide(
      makeTestLayer({
        [CLAUDE_DRIVER]: {
          enabled: true,
          instanceIds: [ProviderInstanceId.make("claude-a"), ProviderInstanceId.make("claude-b")],
          autoFailoverBeforeSideEffects: true,
          cooldownFallbackMs: 15 * 60_000,
        },
      }),
    ),
  ),
);

it.effect(
  "ADR 0032 negative control: never auto-fails over after completed or running side-effecting tools",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pool = yield* ProviderQuotaPoolService.ProviderQuotaPoolService;
      const claudeA = ProviderInstanceId.make("claude-a");
      const claudeB = ProviderInstanceId.make("claude-b");

      const cases: ReadonlyArray<{
        readonly runId: string;
        readonly type: string;
        readonly status: string;
      }> = [
        { runId: "run-cmd-completed", type: "command_execution", status: "completed" },
        { runId: "run-file-running", type: "file_change", status: "running" },
        { runId: "run-mcp-completed", type: "mcp_tool_call", status: "completed" },
        { runId: "run-dynamic-completed", type: "dynamic_tool_call", status: "completed" },
      ];

      for (const [index, entry] of cases.entries()) {
        yield* insertTurnItem(sql, {
          turnItemId: `item-${index}`,
          threadId: "thread-1",
          runId: entry.runId,
          ordinal: 1,
          type: entry.type,
          status: entry.status,
        });

        assert.equal(yield* pool.hasExecutedSideEffects(entry.runId), true);

        const decision = yield* pool.selectFailoverInstance({
          provider: CLAUDE_DRIVER,
          failedInstanceId: claudeA,
          failedRunId: entry.runId,
          nowMs: BASE_NOW_MS,
        });
        assert.deepEqual(decision, {
          action: "park_for_owner",
          reason: "side_effects_executed",
          suggestedInstanceId: claudeB,
        });
      }

      // Failed instance must still be placed into cooldown even when parked
      assert.equal(yield* pool.isInCooldown(claudeA, BASE_NOW_MS + 1_000), true);
    }).pipe(
      Effect.provide(
        makeTestLayer({
          [CLAUDE_DRIVER]: {
            enabled: true,
            instanceIds: [ProviderInstanceId.make("claude-a"), ProviderInstanceId.make("claude-b")],
            autoFailoverBeforeSideEffects: true,
            cooldownFallbackMs: 15 * 60_000,
          },
        }),
      ),
    ),
);

it.effect(
  "parks with no_healthy_instance when the pool is exhausted and pool_disabled when off",
  () =>
    Effect.gen(function* () {
      const pool = yield* ProviderQuotaPoolService.ProviderQuotaPoolService;
      const claudeA = ProviderInstanceId.make("claude-a");
      const claudeB = ProviderInstanceId.make("claude-b");
      const codexA = ProviderInstanceId.make("codex-a");

      // Exhaust claudeB first, then fail claudeA -> no healthy instance left
      yield* pool.recordUsageLimit({
        instanceId: claudeB,
        nowMs: BASE_NOW_MS,
      });
      const exhausted = yield* pool.selectFailoverInstance({
        provider: CLAUDE_DRIVER,
        failedInstanceId: claudeA,
        failedRunId: "run-empty",
        nowMs: BASE_NOW_MS + 1_000,
      });
      assert.deepEqual(exhausted, {
        action: "park_for_owner",
        reason: "no_healthy_instance",
        suggestedInstanceId: null,
      });

      // Disabled pool returns preferredInstanceId for delegation and pool_disabled on failover
      const disabledDelegation = yield* pool.selectInstanceForDelegation({
        provider: CODEX_DRIVER,
        preferredInstanceId: codexA,
        nowMs: BASE_NOW_MS,
      });
      assert.equal(disabledDelegation, codexA);

      const disabledFailover = yield* pool.selectFailoverInstance({
        provider: CODEX_DRIVER,
        failedInstanceId: codexA,
        failedRunId: "run-codex-empty",
        nowMs: BASE_NOW_MS,
      });
      assert.deepEqual(disabledFailover, {
        action: "park_for_owner",
        reason: "pool_disabled",
        suggestedInstanceId: null,
      });
    }).pipe(
      Effect.provide(
        makeTestLayer({
          [CLAUDE_DRIVER]: {
            enabled: true,
            instanceIds: [ProviderInstanceId.make("claude-a"), ProviderInstanceId.make("claude-b")],
            autoFailoverBeforeSideEffects: true,
            cooldownFallbackMs: 15 * 60_000,
          },
          [CODEX_DRIVER]: {
            enabled: false,
            instanceIds: [ProviderInstanceId.make("codex-a")],
            autoFailoverBeforeSideEffects: true,
            cooldownFallbackMs: 15 * 60_000,
          },
        }),
      ),
    ),
);

it.effect(
  "rotates delegation away from a cooled-down preferred instance when accountRotation is enabled",
  () => {
    const codexA = ProviderInstanceId.make("codex-a");
    const codexB = ProviderInstanceId.make("codex-b");
    const makeCodexProvider = (instanceId: ProviderInstanceId, usedPercent: number) =>
      ({
        instanceId,
        driver: CODEX_DRIVER,
        displayName: instanceId,
        enabled: true,
        installed: true,
        availability: "available",
        status: "ready",
        checkedAt: NOW,
        auth: { status: "authenticated", email: `${instanceId}@example.com` },
        models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
        usageLimits: {
          checkedAt: NOW,
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent,
              resetsAt: "2026-11-28T16:00:00.000Z",
            },
          ],
        },
      }) as unknown as ServerProvider;

    return Effect.gen(function* () {
      const pool = yield* ProviderQuotaPoolService.ProviderQuotaPoolService;
      yield* pool.recordUsageLimit({ instanceId: codexA, nowMs: BASE_NOW_MS });

      const selected = yield* pool.selectInstanceForDelegation({
        provider: CODEX_DRIVER,
        preferredInstanceId: codexA,
        model: "gpt-6.2-sol",
        providers: [makeCodexProvider(codexA, 10), makeCodexProvider(codexB, 25)],
        nowMs: BASE_NOW_MS + 1_000,
      });
      assert.equal(selected, codexB);
      assert.isTrue((yield* pool.getCooldownInstanceIds(BASE_NOW_MS + 1_000)).has(codexA));
    }).pipe(
      Effect.provide(
        makeTestLayer(
          {},
          {
            accountRotation: {
              ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
              enabled: true,
              instanceIds: [codexA, codexB],
            },
          },
        ),
      ),
    );
  },
);

it.effect(
  "excludes project-enabled cooling accounts and aliases during delegation, respects expired resets, anchors null resets to failedAtMs, and checks failed side effects",
  () => {
    const codexA = ProviderInstanceId.make("codex-a");
    const codexAlias = ProviderInstanceId.make("codex-alias");
    const codexB = ProviderInstanceId.make("codex-b");
    const projectId = ProjectId.make("proj-cooling");
    const makeCodexProvider = (
      instanceId: ProviderInstanceId,
      usedPercent: number,
      email: string,
    ) =>
      ({
        instanceId,
        driver: CODEX_DRIVER,
        displayName: instanceId,
        enabled: true,
        installed: true,
        availability: "available",
        status: "ready",
        checkedAt: NOW,
        auth: { status: "authenticated", email },
        models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
        usageLimits: {
          checkedAt: NOW,
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent,
              resetsAt: "2026-11-28T16:00:00.000Z",
            },
          ],
        },
      }) as unknown as ServerProvider;

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pool = yield* ProviderQuotaPoolService.ProviderQuotaPoolService;

      // Expired resetAt does not set cooldown.
      yield* pool.recordUsageLimit({
        instanceId: codexB,
        resetAtIso: DateTime.formatIso(DateTime.makeUnsafe(BASE_NOW_MS - 5_000)),
        nowMs: BASE_NOW_MS,
      });
      assert.isFalse((yield* pool.getCooldownInstanceIds(BASE_NOW_MS)).has(codexB));

      // Null reset anchored to failedAtMs expires relative to the failure, not the sweep.
      yield* pool.recordUsageLimit({
        instanceId: codexA,
        failedAtMs: BASE_NOW_MS - 60_000,
        nowMs: BASE_NOW_MS,
      });
      assert.equal(
        yield* pool.getNextCooldownExpiryMs(BASE_NOW_MS),
        BASE_NOW_MS - 60_000 + 15 * 60_000,
      );

      // Even with project-level enabled: true, cooling codexA and its alias remain excluded.
      const selected = yield* pool.selectInstanceForDelegation({
        provider: CODEX_DRIVER,
        preferredInstanceId: codexA,
        model: "gpt-6.2-sol",
        projectId,
        providers: [
          makeCodexProvider(codexA, 5, "same@example.com"),
          makeCodexProvider(codexAlias, 5, "same@example.com"),
          makeCodexProvider(codexB, 50, "other@example.com"),
        ],
        nowMs: BASE_NOW_MS + 1_000,
      });
      assert.equal(selected, codexB);

      // When every marked candidate is cooling or aliases a cooling account, return null.
      yield* pool.recordUsageLimit({
        instanceId: codexB,
        failedAtMs: BASE_NOW_MS,
        nowMs: BASE_NOW_MS,
      });
      const noneHealthy = yield* pool.selectInstanceForDelegation({
        provider: CODEX_DRIVER,
        preferredInstanceId: codexA,
        model: "gpt-6.2-sol",
        projectId,
        providers: [
          makeCodexProvider(codexA, 5, "same@example.com"),
          makeCodexProvider(codexAlias, 5, "same@example.com"),
          makeCodexProvider(codexB, 50, "other@example.com"),
        ],
        nowMs: BASE_NOW_MS + 1_000,
      });
      assert.isNull(noneHealthy);

      // Failed command_execution counts as attempted side effects when includeFailed is true.
      yield* insertTurnItem(sql, {
        turnItemId: "item-failed-only",
        threadId: "thread-failed-only",
        runId: "run-failed-only",
        ordinal: 1,
        type: "command_execution",
        status: "failed",
      });
      assert.equal(yield* pool.hasExecutedSideEffects("run-failed-only"), false);
      assert.equal(
        yield* pool.hasExecutedSideEffects("run-failed-only", { includeFailed: true }),
        true,
      );

      // Far-future resetAtIso values are clamped to at most 7 days from now.
      const sevenDaysMs = 7 * 24 * 60 * 60_000;
      const farFuture = DateTime.formatIso(
        DateTime.makeUnsafe(BASE_NOW_MS + 365 * 24 * 60 * 60_000),
      );
      const codexC = ProviderInstanceId.make("codex-far-future");
      yield* pool.recordUsageLimit({
        instanceId: codexC,
        resetAtIso: farFuture,
        nowMs: BASE_NOW_MS,
      });
      assert.equal(yield* pool.isInCooldown(codexC, BASE_NOW_MS + sevenDaysMs - 1_000), true);
      assert.equal(yield* pool.isInCooldown(codexC, BASE_NOW_MS + sevenDaysMs), false);

      const codexD = ProviderInstanceId.make("codex-far-future-failover");
      yield* pool.selectFailoverInstance({
        provider: CODEX_DRIVER,
        failedInstanceId: codexD,
        failedRunId: "run-far-future",
        resetAtIso: farFuture,
        nowMs: BASE_NOW_MS,
      });
      assert.equal(yield* pool.isInCooldown(codexD, BASE_NOW_MS + sevenDaysMs - 1_000), true);
      assert.equal(yield* pool.isInCooldown(codexD, BASE_NOW_MS + sevenDaysMs), false);
    }).pipe(
      Effect.provide(
        makeTestLayer(
          {},
          {
            accountRotation: {
              ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
              enabled: true,
              instanceIds: [codexA, codexAlias, codexB],
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [codexA]: { enabled: true },
                  [codexAlias]: { enabled: true },
                  [codexB]: { enabled: true },
                },
              },
            },
          },
        ),
      ),
    );
  },
);
