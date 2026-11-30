import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_AGENT_SAFETY_CONFIG,
  ThreadId,
  type AgentSafetyConfig,
  type PeerDelegationEnvelope,
} from "@t3tools/contracts";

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

  it("resolveStretchRoot preserves stretchId on completion wake even when createdBy is user (A-F7)", () => {
    let counter = 0;
    const generateId = () => `generated-${++counter}`;

    const completionWake = StretchBudgetService.resolveStretchRoot({
      createdBy: "user",
      creationSource: "web",
      isCompletionWake: true,
      hasRestartContinuation: false,
      hasUsageLimitContinuation: false,
      hasNotification: false,
      existingStretchId: "stretch-existing",
      generateId,
    });
    expect(completionWake).toEqual({
      stretchId: "stretch-existing",
      mintedNew: false,
      initiator: "delegated",
    });

    const restartContinuation = StretchBudgetService.resolveStretchRoot({
      createdBy: "user",
      creationSource: "web",
      isCompletionWake: false,
      hasRestartContinuation: true,
      hasUsageLimitContinuation: false,
      hasNotification: false,
      existingStretchId: "stretch-existing",
      generateId,
    });
    expect(restartContinuation.stretchId).toBe("stretch-existing");
    expect(restartContinuation.mintedNew).toBe(false);

    const directHuman = StretchBudgetService.resolveStretchRoot({
      createdBy: "user",
      creationSource: "web",
      isCompletionWake: false,
      hasRestartContinuation: false,
      hasUsageLimitContinuation: false,
      hasNotification: false,
      existingStretchId: "stretch-existing",
      generateId,
    });
    expect(directHuman).toEqual({
      stretchId: "generated-1",
      mintedNew: true,
      initiator: "user",
    });

    const scheduledNew = StretchBudgetService.resolveStretchRoot({
      createdBy: "system",
      creationSource: "scheduled_task",
      isCompletionWake: false,
      hasRestartContinuation: false,
      hasUsageLimitContinuation: false,
      hasNotification: false,
      existingStretchId: null,
      generateId,
    });
    expect(scheduledNew).toEqual({
      stretchId: "generated-2",
      mintedNew: true,
      initiator: "scheduled",
    });

    const workflowPreserved = StretchBudgetService.resolveStretchRoot({
      createdBy: "agent",
      creationSource: "workflow",
      isCompletionWake: false,
      hasRestartContinuation: false,
      hasUsageLimitContinuation: false,
      hasNotification: false,
      existingStretchId: "stretch-wf",
      generateId,
    });
    expect(workflowPreserved).toEqual({
      stretchId: "stretch-wf",
      mintedNew: false,
      initiator: "workflow",
    });

    const peerPreserved = StretchBudgetService.resolveStretchRoot({
      createdBy: "agent",
      creationSource: "peer_link",
      isCompletionWake: false,
      hasRestartContinuation: false,
      hasUsageLimitContinuation: false,
      hasNotification: false,
      existingStretchId: "stretch-peer",
      generateId,
    });
    expect(peerPreserved.initiator).toBe("peer");

    const outsideClient = StretchBudgetService.resolveStretchRoot({
      createdBy: "system",
      creationSource: "outside_client",
      isCompletionWake: false,
      hasRestartContinuation: false,
      hasUsageLimitContinuation: false,
      hasNotification: false,
      existingStretchId: "stretch-ext",
      generateId,
    });
    expect(outsideClient.initiator).toBe("outside_client");
  });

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
});
