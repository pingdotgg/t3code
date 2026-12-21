import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_AGENT_SAFETY_CONFIG,
  ThreadId,
  type AgentSafetyConfig,
  type PeerDelegationEnvelope,
} from "@t3tools/contracts";

import { turnBudgetTokens, turnTokenCounts } from "../usage/turnTokenCounts.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as StretchBudgetService from "./StretchBudgetService.ts";

const makeTestLayer = () =>
  StretchBudgetService.layer.pipe(
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(NodeCrypto.layer),
  );

const rootThreadId = ThreadId.make("thread-root-1");

const safetyLimits = (overrides: Partial<AgentSafetyConfig> = {}): AgentSafetyConfig => ({
  ...DEFAULT_AGENT_SAFETY_CONFIG,
  ...overrides,
});

describe("StretchBudgetService", () => {
  it("charges only attributable per-turn tokens, including cache writes and output once", () => {
    const turn = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: true,
      inputTokens: 100,
      cachedInputTokens: 80,
      cacheCreationTokens: 12,
      outputTokens: 10,
      reasoningTokens: 4,
      otherUsage: { inputTokens: 500, outputTokens: 200 },
    } as const;
    expect(turnBudgetTokens(undefined, 71, "completed")).toBe(71);
    expect(turnBudgetTokens(undefined, 71, "interrupted")).toBe(0);
    expect(turnBudgetTokens(undefined, 71, "cancelled")).toBe(0);
    expect(turnBudgetTokens(turn, 71, "interrupted")).toBe(30);
    expect(turnBudgetTokens(turn, 71, "completed")).toBe(30);
    expect(turnBudgetTokens({ ...turn, localCommand: true }, 71, "completed")).toBe(0);
    expect(turnTokenCounts(turn)).toMatchObject({
      totalTokens: 110,
      budgetTokens: 30,
      uncachedInputTokens: 8,
    });
    expect(turnTokenCounts({ ...turn, cachedInputTokens: undefined }).budgetTokens).toBe(22);
    expect(turnTokenCounts({ ...turn, localCommand: true }).budgetTokens).toBe(0);
    expect(turnTokenCounts({ ...turn, usageStatus: "unavailable" }).budgetTokens).toBe(0);
    expect(
      turnTokenCounts({
        usageScope: "main_agent",
        usageStatus: "partial",
        hasSubagents: false,
        outputTokens: 3,
      }).budgetTokens,
    ).toBe(3);
  });

  it.effect(
    "allows exactly maxLiveDelegatesPerStretch across 10 concurrent cross-thread acquire calls (A-F5)",
    () =>
      Effect.gen(function* () {
        const service = yield* StretchBudgetService.StretchBudgetService;
        const limits = safetyLimits({
          maxDepth: 3,
          maxLiveDelegatesPerStretch: 3,
          maxTotalDelegatesPerStretch: 20,
        });

        const results = yield* Effect.all(
          Array.from({ length: 10 }, () =>
            service.acquireDelegateLease({
              stretchId: "stretch-race-1",
              rootThreadId,
              initiator: "user",
              depth: 0,
              limits,
            }),
          ),
          { concurrency: "unbounded" },
        );

        const acquired = results.filter((result) => result.status === "acquired");
        const refused = results.filter(
          (result) => result.status === "refused" && result.reason === "max_live_delegates",
        );

        expect(acquired).toHaveLength(3);
        expect(refused).toHaveLength(7);

        yield* service.releaseDelegateLease("stretch-race-1");
        const afterRelease = yield* service.acquireDelegateLease({
          stretchId: "stretch-race-1",
          rootThreadId,
          initiator: "user",
          depth: 0,
          limits,
        });
        expect(afterRelease.status).toBe("acquired");
        if (afterRelease.status === "acquired") {
          expect(afterRelease.snapshot.liveDelegates).toBe(3);
          expect(afterRelease.snapshot.totalDelegates).toBe(4);
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("checks depth limit first before consuming any lease", () =>
    Effect.gen(function* () {
      const service = yield* StretchBudgetService.StretchBudgetService;
      const limits = safetyLimits({
        maxDepth: 3,
        maxLiveDelegatesPerStretch: 3,
        maxTotalDelegatesPerStretch: 10,
      });

      const result = yield* service.acquireDelegateLease({
        stretchId: "stretch-depth-1",
        rootThreadId,
        initiator: "delegated",
        depth: 3,
        limits,
      });

      expect(result).toEqual({
        status: "refused",
        reason: "max_depth",
        depth: 3,
        maxDepth: 3,
      });

      const paused = yield* service.listPausedStretches();
      expect(paused).toHaveLength(0);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "soft-pauses at maxTotalDelegatesPerStretch and enforces CAS single-winner continuePausedStretch",
    () =>
      Effect.gen(function* () {
        const service = yield* StretchBudgetService.StretchBudgetService;
        const limits = safetyLimits({
          maxDepth: 3,
          maxLiveDelegatesPerStretch: 3,
          maxTotalDelegatesPerStretch: 3,
        });

        for (let i = 0; i < 3; i += 1) {
          const lease = yield* service.acquireDelegateLease({
            stretchId: "stretch-total-1",
            rootThreadId,
            initiator: "user",
            depth: 0,
            limits,
          });
          expect(lease.status).toBe("acquired");
          yield* service.releaseDelegateLease("stretch-total-1");
        }

        const fourth = yield* service.acquireDelegateLease({
          stretchId: "stretch-total-1",
          rootThreadId,
          initiator: "user",
          depth: 0,
          limits,
        });
        expect(fourth.status).toBe("paused");
        if (fourth.status !== "paused") {
          return;
        }
        expect(fourth.snapshot.pauseReason).toBe("max_total_delegates");
        expect(fourth.snapshot.pausedAt).not.toBeNull();
        expect(fourth.snapshot.pauseToken).not.toBeNull();
        const pauseToken = fourth.snapshot.pauseToken!;

        const pausedBeforeContinue = yield* service.listPausedStretches();
        expect(pausedBeforeContinue.map((row) => row.stretchId)).toEqual(["stretch-total-1"]);

        const wrongToken = yield* service.continuePausedStretch({
          stretchId: "stretch-total-1",
          pauseToken: "wrong-token",
          newStretchId: "stretch-wrong",
        });
        expect(wrongToken).toEqual({ continued: false, newStretchId: null });

        const [firstContinue, secondContinue] = yield* Effect.all(
          [
            service.continuePausedStretch({
              stretchId: "stretch-total-1",
              pauseToken,
              newStretchId: "stretch-continued-a",
            }),
            service.continuePausedStretch({
              stretchId: "stretch-total-1",
              pauseToken,
              newStretchId: "stretch-continued-b",
            }),
          ],
          { concurrency: "unbounded" },
        );

        const winners = [firstContinue, secondContinue].filter((entry) => entry.continued);
        const losers = [firstContinue, secondContinue].filter((entry) => !entry.continued);
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(losers[0]).toEqual({ continued: false, newStretchId: null });

        const winningStretchId = winners[0]!.newStretchId!;
        expect(["stretch-continued-a", "stretch-continued-b"]).toContain(winningStretchId);

        const pausedAfterContinue = yield* service.listPausedStretches();
        expect(pausedAfterContinue).toHaveLength(0);

        const freshLease = yield* service.acquireDelegateLease({
          stretchId: winningStretchId,
          rootThreadId,
          initiator: "user",
          depth: 0,
          limits,
        });
        expect(freshLease.status).toBe("acquired");
        if (freshLease.status === "acquired") {
          expect(freshLease.snapshot.totalDelegates).toBe(1);
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("records turn usage atomically and pauses on uncached token budget or max runs", () =>
    Effect.gen(function* () {
      const service = yield* StretchBudgetService.StretchBudgetService;
      yield* service.ensureStretch({
        stretchId: "stretch-usage-tokens",
        rootThreadId,
        initiator: "user",
      });

      const tokenLimits = safetyLimits({
        maxRunsPerStretch: 10,
        stretchUncachedTokenBudget: 1_000,
      });

      const first = yield* service.recordTurnUsage({
        stretchId: "stretch-usage-tokens",
        uncachedTokens: 400,
        estimatedCostMicroUsd: 1_200,
        limits: tokenLimits,
      });
      expect(first.paused).toBe(false);
      expect(first.snapshot.uncachedTokensUsed).toBe(400);
      expect(first.snapshot.estimatedCostMicroUsd).toBe(1_200);

      const second = yield* service.recordTurnUsage({
        stretchId: "stretch-usage-tokens",
        uncachedTokens: 650,
        estimatedCostMicroUsd: 2_000,
        limits: tokenLimits,
      });
      expect(second.paused).toBe(true);
      expect(second.snapshot.uncachedTokensUsed).toBe(1_050);
      expect(second.snapshot.estimatedCostMicroUsd).toBe(3_200);
      expect(second.snapshot.pauseToken).not.toBeNull();

      yield* service.ensureStretch({
        stretchId: "stretch-usage-unattended",
        rootThreadId,
        initiator: "scheduled",
      });

      const runLimits = safetyLimits({
        maxRunsPerStretch: 10,
        maxUnattendedRunsPerStretch: 2,
      });

      const run1 = yield* service.recordTurnUsage({
        stretchId: "stretch-usage-unattended",
        uncachedTokens: 50,
        estimatedCostMicroUsd: 100,
        limits: runLimits,
      });
      expect(run1.paused).toBe(false);

      const run2 = yield* service.recordTurnUsage({
        stretchId: "stretch-usage-unattended",
        uncachedTokens: 50,
        estimatedCostMicroUsd: 100,
        limits: runLimits,
      });
      expect(run2.paused).toBe(true);
      expect(run2.snapshot.pauseToken).not.toBeNull();
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("starts a fresh stretch when a person sends a turn, and only then", () =>
    Effect.gen(function* () {
      const service = yield* StretchBudgetService.StretchBudgetService;
      const sql = yield* SqlClient.SqlClient;
      const limits = safetyLimits({ maxRunsPerStretch: 2 });
      let ordinal = 0;
      const startRun = Effect.fnUntraced(function* (
        runId: string,
        message: Record<string, unknown>,
        run: Record<string, unknown> = {},
      ) {
        ordinal += 1;
        yield* TestClock.adjust("1 second");
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* TestClock.adjust("1 second");
        const messageId = `message-${runId}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
            payload_json
          ) VALUES (
            ${messageId}, ${rootThreadId}, ${runId}, NULL, 'user', 0, ${at}, ${at},
            ${JSON.stringify(message)}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
            completed_at, payload_json
          ) VALUES (
            ${runId}, ${rootThreadId}, ${ordinal}, 'codex', NULL, 'running', ${at}, NULL,
            ${JSON.stringify({ userMessageId: messageId, startedAt: at, ...run })}
          )
        `;
      });
      const steerRun = Effect.fnUntraced(function* (
        runId: string,
        messageId: string,
        message: Record<string, unknown>,
      ) {
        yield* TestClock.adjust("1 second");
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* TestClock.adjust("1 second");
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
            payload_json
          ) VALUES (
            ${messageId}, ${rootThreadId}, ${runId}, NULL, 'user', 0, ${at}, ${at},
            ${JSON.stringify(message)}
          )
        `;
        return yield* service.resolveActiveStretchId(rootThreadId);
      });
      const finishRun = Effect.fnUntraced(function* (runId: string) {
        const stretchId = yield* service.resolveActiveStretchId(rootThreadId);
        yield* service.ensureStretch({ stretchId, rootThreadId, initiator: "user" });
        yield* service.recordTurnUsage({
          stretchId,
          runId,
          uncachedTokens: 0,
          estimatedCostMicroUsd: 0,
          limits,
        });
        return stretchId;
      });

      const typed = { createdBy: "user", creationSource: "web" };
      yield* startRun("human-1", typed);
      const first = yield* finishRun("human-1");

      const automatic: ReadonlyArray<
        readonly [string, Record<string, unknown>, Record<string, unknown>?]
      > = [
        ["agent", { createdBy: "agent" }],
        ["scheduled", { ...typed, scheduledTaskId: "task-1" }],
        ["wake", { ...typed, notification: { kind: "delegated_task" } }],
        ["compaction", { ...typed, idleCompaction: "onReturn" }],
        ["restart", typed, { restartContinuationOfRunId: "human-1" }],
        ["limit", typed, { usageLimitContinuationOfRunId: "human-1" }],
        ["continuity", typed, { continuityContinuationOfRunId: "human-1" }],
        ["queued", typed, { startedAt: null }],
        ["agent answer", { createdBy: "user", creationSource: "server" }],
        ["app message", { createdBy: "user", creationSource: "mcp" }],
        ["older turn", typed, { startedAt: "1970-01-01T00:00:01.500Z" }],
      ];
      for (const [runId, message, run] of automatic) {
        yield* startRun(runId, message, run);
        expect(yield* finishRun(runId), runId).toBe(first);
      }
      expect((yield* service.listPausedStretches()).map((stretch) => stretch.stretchId)).toEqual([
        first,
      ]);

      yield* startRun("human-2", typed);
      const second = yield* service.resolveActiveStretchId(rootThreadId);
      expect(second).not.toBe(first);
      expect(yield* service.listPausedStretches()).toEqual([]);
      const lease = yield* service.acquireDelegateLease({
        stretchId: second,
        rootThreadId,
        initiator: "delegated",
        depth: 1,
        limits,
      });
      expect(lease.status).toBe("acquired");
      expect(yield* service.resolveActiveStretchId(rootThreadId)).toBe(second);

      // Steering a turn that is already running counts too, even when no one started that turn.
      yield* startRun("woken", { ...typed, notification: { kind: "delegated_task" } });
      expect(yield* steerRun("woken", "agent-steer", { createdBy: "agent" })).toBe(second);
      const third = yield* steerRun("woken", "human-steer", typed);
      expect(third).not.toBe(second);
      expect(yield* service.resolveActiveStretchId(rootThreadId)).toBe(third);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it("clampPeerEnvelope monotonically narrows depth and total delegates and rejects exhausted envelopes (B-F4)", () => {
    const localSafety = safetyLimits({
      maxDepth: 3,
      maxTotalDelegatesPerStretch: 16,
    });

    const exhaustedDepth: PeerDelegationEnvelope = {
      stretchId: "stretch-peer-1",
      remainingDepth: 0,
      remainingTotalDelegates: 10,
      initiator: "peer",
    };
    expect(StretchBudgetService.clampPeerEnvelope(exhaustedDepth, localSafety)).toMatchObject({
      allowed: false,
      effectiveMaxDepth: 0,
      effectiveMaxTotal: 0,
    });

    const exhaustedTotal: PeerDelegationEnvelope = {
      stretchId: "stretch-peer-2",
      remainingDepth: 2,
      remainingTotalDelegates: 0,
      initiator: "peer",
    };
    expect(StretchBudgetService.clampPeerEnvelope(exhaustedTotal, localSafety)).toMatchObject({
      allowed: false,
      effectiveMaxDepth: 0,
      effectiveMaxTotal: 0,
    });

    const widerEnvelope: PeerDelegationEnvelope = {
      stretchId: "stretch-peer-3",
      remainingDepth: 6,
      remainingTotalDelegates: 50,
      initiator: "peer",
    };
    expect(StretchBudgetService.clampPeerEnvelope(widerEnvelope, localSafety)).toEqual({
      allowed: true,
      effectiveMaxDepth: 3,
      effectiveMaxTotal: 16,
    });

    const tighterEnvelope: PeerDelegationEnvelope = {
      stretchId: "stretch-peer-4",
      remainingDepth: 2,
      remainingTotalDelegates: 5,
      initiator: "peer",
    };
    expect(StretchBudgetService.clampPeerEnvelope(tighterEnvelope, localSafety)).toEqual({
      allowed: true,
      effectiveMaxDepth: 1,
      effectiveMaxTotal: 5,
    });

    const lastHopEnvelope: PeerDelegationEnvelope = {
      stretchId: "stretch-peer-5",
      remainingDepth: 1,
      remainingTotalDelegates: 4,
      initiator: "peer",
    };
    expect(StretchBudgetService.clampPeerEnvelope(lastHopEnvelope, localSafety)).toEqual({
      allowed: true,
      effectiveMaxDepth: 0,
      effectiveMaxTotal: 4,
    });
  });

  it.effect(
    "does not double count a redelivered run after the service restarts (durable claim)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectory({ prefix: "mncode-stretch-dedupe-" });
        const dbPath = path.join(tempDir, "state.sqlite");
        const layerFor = () =>
          StretchBudgetService.layer.pipe(
            Layer.provideMerge(
              Sqlite.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
            ),
            Layer.provideMerge(NodeCrypto.layer),
          );

        return yield* Effect.gen(function* () {
          const thread = ThreadId.make("thread-stretch-restart");
          const limits = safetyLimits({ maxRunsPerStretch: 10 });

          const first = yield* Effect.gen(function* () {
            const service = yield* StretchBudgetService.StretchBudgetService;
            yield* service.ensureStretch({
              stretchId: `stretch:${thread}`,
              rootThreadId: thread,
              initiator: "user",
            });
            return yield* service.recordTurnUsage({
              stretchId: `stretch:${thread}`,
              runId: "run-restart-1",
              uncachedTokens: 250,
              estimatedCostMicroUsd: 100,
              limits,
            });
          }).pipe(Effect.provide(layerFor()));
          expect(first.snapshot.uncachedTokensUsed).toBe(250);

          // A fresh service instance shares only the database with the first one.
          const replay = yield* Effect.gen(function* () {
            const service = yield* StretchBudgetService.StretchBudgetService;
            return yield* service.recordTurnUsage({
              stretchId: `stretch:${thread}`,
              runId: "run-restart-1",
              uncachedTokens: 250,
              estimatedCostMicroUsd: 100,
              limits,
            });
          }).pipe(Effect.provide(layerFor()));
          expect(replay.snapshot.uncachedTokensUsed).toBe(250);
          expect(replay.snapshot.estimatedCostMicroUsd).toBe(100);

          // The receipt is keyed by run, so a successor stretch is not charged the same run again.
          const successor = yield* Effect.gen(function* () {
            const service = yield* StretchBudgetService.StretchBudgetService;
            yield* service.ensureStretch({
              stretchId: `stretch:${thread}:successor`,
              rootThreadId: thread,
              initiator: "user",
            });
            return yield* service.recordTurnUsage({
              stretchId: `stretch:${thread}:successor`,
              runId: "run-restart-1",
              uncachedTokens: 250,
              estimatedCostMicroUsd: 100,
              limits,
            });
          }).pipe(Effect.provide(layerFor()));
          expect(successor.snapshot.uncachedTokensUsed).toBe(0);
          expect(successor.snapshot.estimatedCostMicroUsd).toBe(0);
        }).pipe(
          Effect.ensuring(fs.remove(tempDir, { recursive: true, force: true }).pipe(Effect.ignore)),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolveActiveStretchId follows continuation successor and recordTurnUsage deduplicates runId",
    () =>
      Effect.gen(function* () {
        const service = yield* StretchBudgetService.StretchBudgetService;
        const thread = ThreadId.make("thread-stretch-continue-active");

        yield* service.ensureStretch({
          stretchId: `stretch:${thread}`,
          rootThreadId: thread,
          initiator: "user",
        });

        const limits = safetyLimits({ maxRunsPerStretch: 1 });
        const first = yield* service.recordTurnUsage({
          stretchId: `stretch:${thread}`,
          runId: "run-idempotent-1",
          uncachedTokens: 250,
          estimatedCostMicroUsd: 100,
          limits,
        });
        expect(first.paused).toBe(true);
        expect(first.snapshot.uncachedTokensUsed).toBe(250);

        // Redelivering the exact same runId must not double-count.
        const duplicate = yield* service.recordTurnUsage({
          stretchId: `stretch:${thread}`,
          runId: "run-idempotent-1",
          uncachedTokens: 250,
          estimatedCostMicroUsd: 100,
          limits,
        });
        expect(duplicate.snapshot.uncachedTokensUsed).toBe(250);
        expect(duplicate.snapshot.estimatedCostMicroUsd).toBe(100);

        const continued = yield* service.continuePausedStretch({
          stretchId: `stretch:${thread}`,
          pauseToken: first.snapshot.pauseToken!,
          newStretchId: `stretch:${thread}:continued-1`,
        });
        expect(continued.continued).toBe(true);

        // Active stretch resolves to the new unpaused successor, and consumed pause is no longer listed.
        expect(yield* service.resolveActiveStretchId(thread)).toBe(`stretch:${thread}:continued-1`);
        const paused = yield* service.listPausedStretches();
        expect(paused.some((row) => row.stretchId === `stretch:${thread}`)).toBe(false);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "reconcileLiveDelegates clamps leaked slots to actual live app-owned subagents on startup",
    () =>
      Effect.gen(function* () {
        const service = yield* StretchBudgetService.StretchBudgetService;
        const sql = yield* SqlClient.SqlClient;
        const thread = ThreadId.make("thread-reconcile-root");
        const limits = safetyLimits({
          maxDepth: 3,
          maxLiveDelegatesPerStretch: 2,
          maxTotalDelegatesPerStretch: 10,
        });

        yield* service.acquireDelegateLease({
          stretchId: `stretch:${thread}`,
          rootThreadId: thread,
          initiator: "user",
          depth: 0,
          limits,
          taskId: "sub-live-app",
        });
        yield* service.acquireDelegateLease({
          stretchId: `stretch:${thread}`,
          rootThreadId: thread,
          initiator: "user",
          depth: 0,
          limits,
          taskId: "sub-done-app",
        });

        // Exhausted before recovery: 2/2 live slots held.
        const blocked = yield* service.acquireDelegateLease({
          stretchId: `stretch:${thread}`,
          rootThreadId: thread,
          initiator: "user",
          depth: 0,
          limits,
        });
        expect(blocked.status).toBe("refused");

        // Seed actual subagent projection: 1 bound live MCP task, 1 bound completed MCP task,
        // 1 unbound user-started app_owned task (must NOT steal or hold a lease), and 1 provider_native.
        const now = "2026-12-07T00:00:00.000Z";
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${thread}, 'proj-1', 'Root', 'codex', 'full-access', 'default',
            NULL, ${now}, ${now}, NULL, NULL, ${JSON.stringify({ lineage: { rootThreadId: thread } })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
            child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json
          ) VALUES
            ('sub-user-unbound', ${thread}, 'run-0', 'node-0', 'codex', NULL, 'child-0', 'app_owned', 'running', '2026-12-06T23:59:00.000Z', NULL, ${now}, '{}'),
            ('sub-live-app', ${thread}, 'run-1', 'node-1', 'codex', NULL, 'child-1', 'app_owned', 'running', ${now}, NULL, ${now}, '{}'),
            ('sub-done-app', ${thread}, 'run-1', 'node-1', 'codex', NULL, 'child-2', 'app_owned', 'completed', ${now}, ${now}, ${now}, '{}'),
            ('sub-live-native', ${thread}, 'run-1', 'node-1', 'codex', NULL, NULL, 'provider_native', 'running', ${now}, NULL, ${now}, '{}')
        `;

        const summary = yield* service.reconcileLiveDelegates();
        expect(summary).toEqual({ reconciledRows: 1, releasedSlots: 1 });

        // Unbound user-started task MUST NOT own or release an MCP stretch lease.
        const unboundRelease = yield* service.releaseDelegateLeaseByTask("sub-user-unbound");
        expect(unboundRelease).toBe(false);

        // Reclaimed 1 slot -> next acquire succeeds (liveDelegates becomes 2).
        const afterReconcile = yield* service.acquireDelegateLease({
          stretchId: `stretch:${thread}`,
          rootThreadId: thread,
          initiator: "user",
          depth: 0,
          limits,
          taskId: "sub-new-app",
        });
        expect(afterReconcile.status).toBe("acquired");
        if (afterReconcile.status === "acquired") {
          expect(afterReconcile.snapshot.liveDelegates).toBe(2);
        }

        // Bound active task settles its exact stretch idempotently across restarts.
        const firstRelease = yield* service.releaseDelegateLeaseByTask("sub-live-app");
        expect(firstRelease).toBe(true);
        const duplicateRelease = yield* service.releaseDelegateLeaseByTask("sub-live-app");
        expect(duplicateRelease).toBe(false);
        const rows = yield* sql<{ readonly live_delegates: number }>`
          SELECT live_delegates FROM orchestration_v2_stretch_budgets
          WHERE stretch_id = ${`stretch:${thread}`}
        `;
        expect(rows[0]?.live_delegates).toBe(1);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
