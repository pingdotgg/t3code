import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import {
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";

const { layerDatabase, layerEffectOutbox, layerAll: layerTest } = makePersistenceLayers();
const layerIsolatedOutbox = Layer.fresh(EffectOutbox.layer.pipe(Layer.provideMerge(layerDatabase)));

const withTurnLimit = (limit?: string) =>
  layerIsolatedOutbox.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: limit === undefined ? {} : { T3CODE_MAX_CONCURRENT_TURNS: limit },
        }),
      ),
    ),
  );

function makeWorkerLayer(
  workerId: string,
  outbox: EffectOutbox.EffectOutboxV2["Service"],
  execute: EffectWorker.OrchestrationEffectExecutorV2["Service"]["execute"],
) {
  return EffectWorker.layerWithOptions({ workerId }).pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
        Layer.succeed(
          EffectWorker.OrchestrationEffectExecutorV2,
          EffectWorker.OrchestrationEffectExecutorV2.of({ execute }),
        ),
      ),
    ),
  );
}

it.layer(layerTest)("EffectOutboxV2 and EffectWorkerV2", (it) => {
  it.effect("keeps one durable effect across command retries and executes it once", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const commandId = CommandId.make("command:outbox-effect-recovery");
      const threadId = ThreadId.make("thread:outbox-effect-recovery");
      const event = threadCreatedEvent("event:outbox-effect-recovery", makeThread(threadId, now));
      const effect = {
        id: "effect:outbox-effect-recovery",
        commandId,
        threadId,
        request: {
          type: "provider-turn.start" as const,
          runId: RunId.make("run:outbox-effect-recovery"),
        },
      };

      const first = yield* eventSink.commitCommand({
        commandId,
        threadId,
        commandType: "foundation.effect-recovery",
        acceptedAt: now,
        events: [event],
        effects: [effect],
      });
      const retry = yield* eventSink.commitCommand({
        commandId,
        threadId,
        commandType: "foundation.effect-recovery",
        acceptedAt: now,
        events: [event],
        effects: [effect],
      });

      assert.isTrue(first.committed);
      assert.isFalse(retry.committed);
      assert.equal(retry.receipt.resultSequence, first.receipt.resultSequence);
      assert.lengthOf(retry.storedEvents, 1);
      assert.lengthOf(yield* outbox.listByCommandId(commandId), 1);

      const executionCount = yield* Ref.make(0);
      const layerWorker = makeWorkerLayer("recovery-worker", outbox, () =>
        Ref.update(executionCount, (count) => count + 1),
      );
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        assert.isTrue(yield* worker.runOnce());
        assert.isFalse(yield* worker.runOnce());
      }).pipe(Effect.provide(layerWorker));

      assert.equal(yield* Ref.get(executionCount), 1);
      assert.equal(Option.getOrThrow(yield* outbox.get(effect.id)).status, "succeeded");
    }),
  );

  it.effect("interrupts a running process-bound effect when it is cancelled", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:outbox-cancel-running");
      const effectId = "effect:outbox-cancel-running";
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      yield* outbox.enqueue([
        {
          id: effectId,
          commandId: CommandId.make("command:outbox-cancel-running"),
          threadId,
          request: { type: "provider-turn.start", runId: RunId.make("run:outbox-cancel-running") },
        },
      ]);

      const layerWorker = makeWorkerLayer("cancellation-worker", outbox, () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined).pipe(Effect.ignore)),
        ),
      );

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const workerFiber = yield* worker.runOnce().pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const cancelledIds = yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "The owning run was interrupted.",
        });
        assert.deepEqual(cancelledIds, [effectId]);
        yield* outbox.signalCancellations(cancelledIds);
        assert.isTrue(yield* Fiber.join(workerFiber));
        yield* Deferred.await(interrupted);
      }).pipe(Effect.provide(layerWorker));

      assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "cancelled");
    }),
  );

  it.effect("does not start an effect that was cancelled during claim registration", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:outbox-cancelled-during-claim");
      const effectId = "effect:outbox-cancelled-during-claim";
      yield* outbox.enqueue([
        {
          id: effectId,
          commandId: CommandId.make("command:outbox-cancelled-during-claim"),
          threadId,
          request: { type: "terminal.cleanup" },
        },
      ]);

      const executionCount = yield* Ref.make(0);
      const cancelDuringClaim: EffectOutbox.EffectOutboxV2["Service"] = {
        ...outbox,
        claimNext: (input) =>
          outbox.claimNext(input).pipe(
            Effect.tap((claimed) =>
              Option.isSome(claimed)
                ? outbox.cancelUnsettled({
                    threadId,
                    effectTypes: ["terminal.cleanup"],
                    reason: "Cancelled right after claim",
                  })
                : Effect.void,
            ),
          ),
      };
      const layerWorker = makeWorkerLayer("claim-cancellation-worker", cancelDuringClaim, () =>
        Ref.update(executionCount, (count) => count + 1),
      );

      assert.isTrue(
        yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
          Effect.flatMap((worker) => worker.runOnce()),
          Effect.provide(layerWorker),
        ),
      );
      assert.equal(yield* Ref.get(executionCount), 0);
      assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "cancelled");
    }),
  );

  it.effect("reserves slots per profile while starts are still in flight", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* sql`INSERT INTO workspace_profiles(id,name,position,settings_json) VALUES ('other','Other',2,'{}')`;
      for (const id of ["a", "b", "c"]) {
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES (${id},${id},${"/" + id},'[]','1','1')`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${id},${id},'task','codex','default','default','1','1','{}')`;
        yield* outbox.enqueue([
          {
            id,
            commandId: CommandId.make(id),
            threadId: ThreadId.make(id),
            request: { type: "provider-turn.start", runId: RunId.make(id) },
          },
        ]);
      }
      yield* sql`UPDATE profile_projects SET profile_id='other' WHERE project_id='c'`;
      const claim = () => outbox.claimNext({ workerId: "w" });
      assert.equal(Option.getOrThrow(yield* claim()).id, "a");
      assert.equal(Option.getOrThrow(yield* claim()).id, "c");
      assert.isTrue(Option.isNone(yield* claim()));
      yield* outbox.succeed({ effectId: "a", workerId: "w" });
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
        VALUES ('busy-a','a',1,'codex','running','1','{}')`;
      assert.isTrue(Option.isNone(yield* claim()));
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='busy-a'`;
      assert.equal(Option.getOrThrow(yield* claim()).id, "b");
      yield* outbox.succeed({ effectId: "b", workerId: "w" });
      yield* outbox.succeed({ effectId: "c", workerId: "w" });
    }),
  );
  it.effect.each([undefined, "0", "65", "1.5", "invalid", "1"] as const)(
    "limits concurrent starts on unmapped threads with server setting %s",
    (limit) =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const starts = Array.from({ length: 6 }, (_, index) => ({
          id: `start:${index}`,
          commandId: CommandId.make(`cmd:${index}`),
          threadId: ThreadId.make(`thread:${index}`),
          request: { type: "provider-turn.start" as const, runId: RunId.make(`run:${index}`) },
        }));
        yield* outbox.enqueue(starts);
        const claims = yield* Effect.forEach(
          starts,
          ({ id }) => outbox.claimNext({ workerId: id, lane: "turns" }),
          { concurrency: "unbounded" },
        );
        assert.equal(claims.filter(Option.isSome).length, limit === "1" ? 1 : 4);
        assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt({ lane: "turns" })));
      }).pipe(Effect.provide(withTurnLimit(limit))),
  );

  it.effect("counts each running thread once across profiles and lets it restart at capacity", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* sql`INSERT INTO workspace_profiles(id,name,position,settings_json) VALUES ('other','Other',2,'{}')`;
      for (const id of ["a", "b"]) {
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
          VALUES (${id},${id},${"/" + id},'[]','1','1')`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
          VALUES (${id},${id},'task','codex','default','default','1','1','{}')`;
      }
      yield* sql`UPDATE profile_projects SET profile_id='other' WHERE project_id='b'`;
      const start = (id: string) => ({
        id,
        commandId: CommandId.make(id),
        threadId: ThreadId.make(id),
        request: { type: "provider-turn.start" as const, runId: RunId.make(id) },
      });
      const claim = outbox.claimNext({ workerId: "w", lane: "turns" });
      yield* outbox.enqueue([start("a"), start("b"), start("unmapped")]);
      assert.equal(Option.getOrThrow(yield* claim).id, "a");
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
        VALUES ('busy-a','a',1,'codex','running','1','{}')`;
      assert.equal(Option.getOrThrow(yield* claim).id, "b");
      yield* outbox.succeed({ effectId: "a", workerId: "w" });
      assert.isTrue(Option.isNone(yield* claim));
      yield* outbox.enqueue([
        {
          id: "restart",
          commandId: CommandId.make("restart"),
          threadId: ThreadId.make("a"),
          request: {
            type: "provider-turn.restart",
            runId: RunId.make("restart"),
            providerSessionId: ProviderSessionId.make("session"),
            providerThreadId: ProviderThreadId.make("thread"),
            providerTurnId: ProviderTurnId.make("turn"),
            interruptedAttemptId: RunAttemptId.make("attempt"),
          },
        },
      ]);
      assert.equal(Option.getOrThrow(yield* claim).id, "restart");
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='busy-a'`;
      assert.isTrue(Option.isNone(yield* claim));
      yield* outbox.succeed({ effectId: "restart", workerId: "w" });
      assert.equal(Option.getOrThrow(yield* claim).id, "unmapped");
    }).pipe(Effect.provide(withTurnLimit("2"))),
  );

  it.effect("allows only one worker to claim an available effect and wakes settle waiters", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const exclusiveId = "effect:outbox-exclusive-claim";
      yield* outbox.enqueue([
        {
          id: exclusiveId,
          commandId: CommandId.make("command:outbox-exclusive-claim"),
          threadId: ThreadId.make("thread:outbox-exclusive-claim"),
          request: {
            type: "provider-turn.start",
            runId: RunId.make("run:outbox-exclusive-claim"),
          },
        },
      ]);

      const claims = yield* Effect.all(
        [outbox.claimNext({ workerId: "worker-a" }), outbox.claimNext({ workerId: "worker-b" })],
        { concurrency: "unbounded" },
      );
      assert.equal(claims.filter(Option.isSome).length, 1);
      assert.equal(claims.filter(Option.isNone).length, 1);
      if (Option.isSome(claims[0])) {
        yield* outbox.succeed({ effectId: claims[0].value.id, workerId: "worker-a" });
      }
      if (Option.isSome(claims[1])) {
        yield* outbox.succeed({ effectId: claims[1].value.id, workerId: "worker-b" });
      }

      const settledId = "effect:outbox-await-settled";
      yield* outbox.enqueue([
        {
          id: settledId,
          commandId: CommandId.make("command:outbox-await-settled"),
          threadId: ThreadId.make("thread:outbox-await-settled"),
          request: {
            type: "provider-runtime.continue",
            sourceRunId: RunId.make("run:outbox-await-settled"),
          },
        },
      ]);
      const waiter = yield* outbox.awaitSettled(settledId).pipe(Effect.forkChild);
      assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "settle-worker" })));
      yield* Effect.yieldNow;
      assert.isUndefined(waiter.pollUnsafe());
      yield* outbox.succeed({ effectId: settledId, workerId: "settle-worker" });
      yield* Fiber.join(waiter);
      yield* outbox.awaitSettled(settledId);
    }),
  );

  it.effect("fails an effect type this build does not know from the housekeeping lane", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        )
        VALUES ('effect:unknown-type', 'command:unknown-type', 'thread:unknown-type',
          'future.effect', '{"type":"future.effect"}', 'pending', ${now}, ${now}, ${now})
      `;
      assert.isTrue(
        Option.isNone(yield* outbox.claimNext({ workerId: "unknown-type", lane: "housekeeping" })),
      );
      const [row] = yield* sql<{ readonly status: string }>`
        SELECT status FROM orchestration_v2_effect_outbox WHERE effect_id = 'effect:unknown-type'
      `;
      assert.equal(row?.status, "failed");
    }).pipe(Effect.provide(layerIsolatedOutbox)),
  );

  it.effect("prunes settled effects past retention in batches and keeps the rest", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const insertRows = (
        prefix: string,
        count: number,
        status: EffectOutbox.OrchestrationEffectStatusV2,
        completedAgo: Duration.Duration | null,
      ) => {
        const completedAt =
          completedAgo === null
            ? null
            : DateTime.formatIso(DateTime.subtractDuration(now, completedAgo));
        const createdAt = DateTime.formatIso(now);
        return sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status,
            available_at, created_at, updated_at, completed_at
          )
          SELECT ${prefix} || i, 'command:prune', 'thread:prune', 'terminal.cleanup',
            '{"type":"terminal.cleanup"}', ${status}, ${createdAt}, ${createdAt}, ${createdAt},
            ${completedAt}
          FROM n
        `;
      };
      const old = Duration.sum(EffectOutbox.SETTLED_EFFECT_RETENTION, Duration.minutes(1));
      const recent = Duration.subtract(EffectOutbox.SETTLED_EFFECT_RETENTION, Duration.minutes(1));
      yield* insertRows("succeeded-old:", 1_201, "succeeded", old);
      yield* insertRows("cancelled-old:", 2, "cancelled", old);
      yield* insertRows("succeeded-recent:", 1, "succeeded", recent);
      yield* insertRows("failed-old:", 1, "failed", old);
      yield* insertRows("pending:", 1, "pending", null);
      yield* insertRows("running:", 1, "running", null);

      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      assert.equal(
        yield* outbox.pruneSettled.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        ),
        1_203,
      );
      const [pruneQuery, pruneParams] = statements[0]!;
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${pruneQuery}`,
        pruneParams,
      );
      assert.isTrue(
        plan.some((row) =>
          row.detail.includes(
            "orchestration_v2_effect_outbox_prune_settled_idx (status=? AND completed_at<?)",
          ),
        ),
      );
      const remaining = yield* sql<{ readonly effect_id: string }>`
        SELECT effect_id FROM orchestration_v2_effect_outbox ORDER BY effect_id
      `;
      assert.deepEqual(
        remaining.map((row) => row.effect_id),
        ["failed-old:1", "pending:1", "running:1", "succeeded-recent:1"],
      );
      assert.equal(yield* outbox.pruneSettled, 0);
    }).pipe(Effect.provide(layerIsolatedOutbox)),
  );

  it.effect("wakes claimers when cancellation unblocks same-thread work", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const commandId = CommandId.make("command:outbox-cancellation-wakeup");
      const threadId = ThreadId.make("thread:outbox-cancellation-wakeup");
      yield* outbox.enqueue([
        {
          id: "effect:outbox-cancellation-wakeup:a-running",
          commandId,
          threadId,
          request: {
            type: "provider-turn.start",
            runId: RunId.make("run:outbox-cancellation-wakeup"),
          },
        },
        {
          id: "effect:outbox-cancellation-wakeup:b-pending",
          commandId,
          threadId,
          request: { type: "terminal.cleanup" },
        },
      ]);

      const running = Option.getOrThrow(yield* outbox.claimNext({ workerId: "wakeup-worker" }));
      assert.equal(running.request.type, "provider-turn.start");

      const cancelledIds = yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "Test cancellation wakeup.",
      });
      yield* outbox.signalCancellations(cancelledIds);

      const wake = yield* outbox.awaitAvailable("housekeeping").pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.isDefined(wake.pollUnsafe());

      const unblocked = Option.getOrThrow(yield* outbox.claimNext({ workerId: "wakeup-worker" }));
      assert.equal(unblocked.request.type, "terminal.cleanup");
      yield* outbox.succeed({ effectId: unblocked.id, workerId: "wakeup-worker" });
    }).pipe(Effect.provide(Layer.fresh(layerEffectOutbox))),
  );

  it.effect("claims other threads' work ahead of a deleted thread's cleanup", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const workerId = "deleted-cleanup-worker";
      const deletedThreadId = ThreadId.make("thread:outbox-deleted-cleanup:deleted");
      const deleteCommandId = CommandId.make("command:outbox-deleted-cleanup:delete");
      yield* outbox.enqueue(
        (["scheduled-tasks.cleanup", "terminal.cleanup", "thread-content.purge"] as const).map(
          (type, index) => ({
            id: `effect:outbox-deleted-cleanup:a-${index}-${type}`,
            commandId: deleteCommandId,
            threadId: deletedThreadId,
            request: { type },
          }),
        ),
      );
      yield* outbox.enqueue([
        {
          id: "effect:outbox-deleted-cleanup:b-archive-cleanup",
          commandId: CommandId.make("command:outbox-deleted-cleanup:archive"),
          threadId: ThreadId.make("thread:outbox-deleted-cleanup:archived"),
          request: { type: "terminal.cleanup" },
        },
        {
          id: "effect:outbox-deleted-cleanup:c-turn-start",
          commandId: CommandId.make("command:outbox-deleted-cleanup:turn"),
          threadId: ThreadId.make("thread:outbox-deleted-cleanup:live"),
          request: {
            type: "provider-turn.start",
            runId: RunId.make("run:outbox-deleted-cleanup"),
          },
        },
      ]);

      const claimed: Array<string> = [];
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      while (true) {
        const next = yield* outbox.claimNext({ workerId }).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        if (Option.isNone(next)) break;
        claimed.push(next.value.id);
        yield* outbox.succeed({ effectId: next.value.id, workerId });
      }
      assert.deepEqual(claimed, [
        "effect:outbox-deleted-cleanup:b-archive-cleanup",
        "effect:outbox-deleted-cleanup:c-turn-start",
        "effect:outbox-deleted-cleanup:a-0-scheduled-tasks.cleanup",
        "effect:outbox-deleted-cleanup:a-1-terminal.cleanup",
        "effect:outbox-deleted-cleanup:a-2-thread-content.purge",
      ]);
      // Without this index every claim reads the whole backlog of a large deletion.
      const [claimQuery, claimParams] = statements[0]!;
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${claimQuery}`,
        claimParams,
      );
      assert.isTrue(
        plan.some((row) => row.detail.includes("orchestration_v2_effect_outbox_claim_live_idx")),
      );
    }).pipe(Effect.provide(Layer.fresh(layerEffectOutbox))),
  );

  it.effect("keeps later thread effects behind an earlier effect waiting to retry", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "retry-order-worker";
      const threadId = ThreadId.make("thread:outbox-retry-order");
      yield* outbox.enqueue([
        {
          id: "effect:outbox-retry-order:z-rollback",
          commandId: CommandId.make("command:outbox-retry-order"),
          threadId,
          request: {
            type: "provider-thread.rollback",
            providerThreadId: ProviderThreadId.make("provider-thread:outbox-retry-order"),
            checkpointId: CheckpointId.make("checkpoint:outbox-retry-order"),
            scopeId: CheckpointScopeId.make("scope:outbox-retry-order"),
          },
        },
      ]);
      const rollback = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
      yield* outbox.retry({
        effectId: rollback.id,
        workerId,
        error: "rollback failed once",
        delayMs: 60_000,
      });

      yield* outbox.enqueue([
        {
          id: "effect:outbox-retry-order:a-start",
          commandId: CommandId.make("command:outbox-retry-order:start"),
          threadId,
          request: { type: "provider-turn.start", runId: RunId.make("run:outbox-retry-order") },
        },
        {
          id: "effect:outbox-retry-order:b-title",
          commandId: CommandId.make("command:outbox-retry-order:title"),
          threadId,
          request: { type: "thread-title.generate", kind: { type: "regenerate" } },
        },
      ]);
      assert.equal(
        Option.getOrUndefined(yield* outbox.claimNext({ workerId }))?.id,
        "effect:outbox-retry-order:b-title",
      );
      assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
      assert.equal(
        DateTime.formatIso(Option.getOrThrow(yield* outbox.nextClaimableAt())),
        Option.getOrThrow(yield* outbox.get(rollback.id)).availableAt,
      );

      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-thread.rollback"],
        reason: "Test cleanup.",
      });
      assert.equal(
        Option.getOrUndefined(yield* outbox.claimNext({ workerId }))?.id,
        "effect:outbox-retry-order:a-start",
      );
      yield* outbox.succeed({ effectId: "effect:outbox-retry-order:a-start", workerId });
      yield* outbox.succeed({ effectId: "effect:outbox-retry-order:b-title", workerId });
      assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
    }).pipe(Effect.provide(Layer.fresh(layerEffectOutbox))),
  );

  const clockSetBackStart = (name: string) => ({
    id: `effect:outbox-clock-set-back:${name}`,
    commandId: CommandId.make(`command:outbox-clock-set-back:${name}`),
    threadId: ThreadId.make(`thread:outbox-clock-set-back:${name}`),
    request: {
      type: "provider-turn.start" as const,
      runId: RunId.make(`run:outbox-clock-set-back:${name}`),
    },
  });

  it.effect("keeps only each effect's own delay when the clock is set back", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "clock-set-back-worker";
      const claimedId = outbox
        .claimNext({ workerId })
        .pipe(Effect.map((claimed) => Option.getOrUndefined(claimed)?.id));
      const retried = [clockSetBackStart("retry-a"), clockSetBackStart("retry-b")];
      const due = clockSetBackStart("due");

      yield* TestClock.adjust("2 hours");
      yield* outbox.enqueue(retried);
      for (const { id } of retried) {
        assert.equal(yield* claimedId, id);
        yield* outbox.retry({ effectId: id, workerId, error: "failed once", delayMs: 10_250 });
      }
      yield* outbox.enqueue([due]);

      yield* TestClock.setTime(0);
      assert.equal(yield* claimedId, due.id);
      yield* TestClock.adjust("10249 millis");
      assert.isUndefined(yield* claimedId);
      yield* TestClock.adjust("1 millis");
      assert.deepEqual([yield* claimedId, yield* claimedId], [retried[0]?.id, retried[1]?.id]);
    }).pipe(Effect.provide(Layer.fresh(layerEffectOutbox))),
  );

  it.effect("finds waiting effects when the clock was set back before the first claim", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "clock-set-back-restart-worker";
      const due = clockSetBackStart("restart");
      yield* TestClock.adjust("2 hours");
      yield* outbox.enqueue([due]);

      yield* TestClock.setTime(0);
      assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
      assert.equal(DateTime.toEpochMillis(Option.getOrThrow(yield* outbox.nextClaimableAt())), 0);
      assert.equal(Option.getOrUndefined(yield* outbox.claimNext({ workerId }))?.id, due.id);
    }).pipe(Effect.provide(Layer.fresh(layerEffectOutbox))),
  );

  it.effect("runs distinct threads concurrently while serializing effects within a thread", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const commandId = CommandId.make("command:outbox-concurrent-effects");
      const threadA = ThreadId.make("thread:outbox-concurrent-effects:a");
      const threadB = ThreadId.make("thread:outbox-concurrent-effects:b");
      const effectA1 = "effect:outbox-concurrent-effects:a1";
      const effectA2 = "effect:outbox-concurrent-effects:a2";
      const effectB1 = "effect:outbox-concurrent-effects:b1";
      const gates = new Map([
        [
          effectA1,
          { started: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() },
        ],
        [
          effectA2,
          { started: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() },
        ],
        [
          effectB1,
          { started: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() },
        ],
      ]);
      const settled = yield* Deferred.make<void>();
      const completed = yield* Ref.make(0);

      const effectB1Settled = yield* Deferred.make<void>();
      const trackedOutbox: EffectOutbox.EffectOutboxV2["Service"] = {
        ...outbox,
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(
              Effect.tap(() =>
                Effect.all([
                  input.effectId === effectB1
                    ? Deferred.succeed(effectB1Settled, undefined)
                    : Effect.void,
                  Ref.updateAndGet(completed, (count) => count + 1).pipe(
                    Effect.flatMap((count) =>
                      count === 3 ? Deferred.succeed(settled, undefined) : Effect.void,
                    ),
                  ),
                ]),
              ),
            ),
      };
      const layerWorker = makeWorkerLayer("concurrency-worker", trackedOutbox, (effect) => {
        const gate = gates.get(effect.id);
        if (gate === undefined) return Effect.die(`Missing gate for ${effect.id}`);
        return Effect.gen(function* () {
          if (effect.id === effectA2) {
            const firstOnThreadA = yield* outbox.get(effectA1).pipe(Effect.orDie);
            assert.isTrue(Option.isSome(firstOnThreadA));
            if (Option.isSome(firstOnThreadA)) {
              assert.equal(firstOnThreadA.value.status, "succeeded");
            }
          }
          yield* Deferred.succeed(gate.started, undefined);
          yield* Deferred.await(gate.release);
        });
      });

      yield* Effect.gen(function* () {
        yield* EffectWorker.runDaemonWithOptions({ lanes: { turns: { concurrency: 2 } } }).pipe(
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* outbox.enqueue([
          {
            id: effectA1,
            commandId,
            threadId: threadA,
            request: { type: "provider-turn.start", runId: RunId.make("run:outbox-conc:a1") },
          },
          {
            id: effectA2,
            commandId,
            threadId: threadA,
            request: { type: "provider-turn.start", runId: RunId.make("run:outbox-conc:a2") },
          },
          {
            id: effectB1,
            commandId,
            threadId: threadB,
            request: { type: "provider-turn.start", runId: RunId.make("run:outbox-conc:b1") },
          },
        ]);
        yield* outbox.notifyAvailable(["turns"], 3);

        yield* Effect.all([
          Deferred.await(gates.get(effectA1)!.started),
          Deferred.await(gates.get(effectB1)!.started),
        ]);
        assert.isFalse(yield* Deferred.isDone(gates.get(effectA2)!.started));

        yield* Deferred.succeed(gates.get(effectB1)!.release, undefined);
        yield* Deferred.await(effectB1Settled);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isFalse(yield* Deferred.isDone(gates.get(effectA2)!.started));

        yield* Deferred.succeed(gates.get(effectA1)!.release, undefined);
        yield* Deferred.await(gates.get(effectA2)!.started);
        yield* Deferred.succeed(gates.get(effectA2)!.release, undefined);
        yield* Deferred.await(settled);
        assert.isTrue(
          (yield* outbox.listByCommandId(commandId)).every(
            (effect) => effect.status === "succeeded",
          ),
        );
      }).pipe(Effect.provide(layerWorker), Effect.scoped);
    }),
  );

  it.effect("starts turns while slow title generations hold every title slot", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const commandId = CommandId.make("command:outbox-title-starvation");
      const titleThreads = ["a", "b", "c"].map((suffix) =>
        ThreadId.make(`thread:outbox-title-starvation:${suffix}`),
      );
      const started = yield* Queue.unbounded<EffectOutbox.OrchestrationEffectRequestV2["type"]>();
      const release = yield* Deferred.make<void>();
      const layerWorker = makeWorkerLayer("title-starvation-worker", outbox, (effect) =>
        Queue.offer(started, effect.request.type).pipe(Effect.andThen(Deferred.await(release))),
      );

      yield* Effect.gen(function* () {
        const effects = [
          ...titleThreads.map((threadId, index) => ({
            id: `effect:outbox-title-starvation:${index}-title`,
            commandId,
            threadId,
            request: {
              type: "thread-title.generate" as const,
              kind: { type: "regenerate" as const },
            },
          })),
          ...titleThreads.slice(0, 2).map((threadId, index) => ({
            id: `effect:outbox-title-starvation:turn-start:${index}`,
            commandId,
            threadId,
            request: {
              type: "provider-turn.start" as const,
              runId: RunId.make(`run:outbox-title-starvation:${index}`),
            },
          })),
        ];
        yield* EffectWorker.runDaemonWithOptions({ lanes: { turns: { concurrency: 2 } } }).pipe(
          Effect.forkScoped,
        );
        yield* outbox.enqueue(effects);
        yield* outbox.notifyAvailable(EffectOutbox.EFFECT_LANES, effects.length);
        assert.deepEqual((yield* Queue.takeN(started, 5)).toSorted(), [
          "provider-turn.start",
          "provider-turn.start",
          "thread-title.generate",
          "thread-title.generate",
          "thread-title.generate",
        ]);

        yield* Deferred.succeed(release, undefined);
        yield* Effect.forEach(effects, (effect) => outbox.awaitSettled(effect.id));
      }).pipe(Effect.provide(layerWorker), Effect.scoped);
    }),
  );

  it.effect("starts later thread work behind a delegated-task stop that never returns", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:outbox-hung-delegated-stop");
      const stopEffectId = "effect:outbox-hung-delegated-stop:stop";
      const stopStarted = yield* Deferred.make<void>();
      const turnStarted = yield* Deferred.make<void>();
      yield* outbox.enqueue([
        {
          id: stopEffectId,
          commandId: CommandId.make("command:outbox-hung-delegated-stop:stop"),
          threadId,
          request: { type: "delegated-tasks.stop" },
        },
      ]);

      const layerWorker = makeWorkerLayer("hung-delegated-stop-worker", outbox, (effect) =>
        effect.request.type === "delegated-tasks.stop"
          ? Deferred.succeed(stopStarted, undefined).pipe(Effect.andThen(Effect.never))
          : Deferred.succeed(turnStarted, undefined),
      );

      yield* Effect.gen(function* () {
        yield* EffectWorker.runDaemonWithOptions({ lanes: { turns: { concurrency: 2 } } }).pipe(
          Effect.forkScoped,
        );
        yield* Deferred.await(stopStarted);
        yield* outbox.enqueue([
          {
            id: "effect:outbox-hung-delegated-stop:turn",
            commandId: CommandId.make("command:outbox-hung-delegated-stop:turn"),
            threadId,
            request: {
              type: "provider-turn.start",
              runId: RunId.make("run:outbox-hung-delegated-stop"),
            },
          },
        ]);
        yield* outbox.notifyAvailable();

        const turn = yield* Deferred.await(turnStarted).pipe(
          Effect.timeoutOption("1 hour"),
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 hour");
        assert.isTrue(
          Option.isSome(yield* Fiber.join(turn)),
          "provider-turn.start never ran behind the hung delegated-tasks.stop",
        );
        const stop = Option.getOrThrow(yield* outbox.get(stopEffectId));
        assert.equal(stop.status, "failed");
        assert.include(stop.lastError ?? "", "Timed out");
      }).pipe(
        Effect.provide(layerWorker),
        Effect.scoped,
        Effect.ensuring(
          outbox
            .cancelUnsettled({
              threadId,
              effectTypes: ["delegated-tasks.stop", "provider-turn.start"],
              reason: "fixture complete",
            })
            .pipe(Effect.orDie),
        ),
      );
    }),
  );

  it.effect(
    "starts another thread's turn while every worker holds a start that never returns",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const wedgedThreadIds = [0, 1].map((index) =>
          ThreadId.make(`thread:outbox-hung-starts:wedged:${index}`),
        );
        const otherThreadId = ThreadId.make("thread:outbox-hung-starts:other");
        const wedgedStarted = yield* Deferred.make<void>();
        const otherStarted = yield* Deferred.make<void>();
        const wedgedCount = yield* Ref.make(0);
        yield* outbox.enqueue(
          wedgedThreadIds.map((threadId, index) => ({
            id: `effect:outbox-hung-starts:wedged:${index}`,
            commandId: CommandId.make(`command:outbox-hung-starts:wedged:${index}`),
            threadId,
            request: {
              type: "provider-turn.start",
              runId: RunId.make(`run:outbox-hung-starts:wedged:${index}`),
            },
          })),
        );

        const layerWorker = makeWorkerLayer("hung-starts-worker", outbox, (effect) =>
          effect.threadId === otherThreadId
            ? Deferred.succeed(otherStarted, undefined)
            : Ref.updateAndGet(wedgedCount, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count === wedgedThreadIds.length
                    ? Deferred.succeed(wedgedStarted, undefined)
                    : Effect.void,
                ),
                Effect.andThen(Effect.never),
              ),
        );

        yield* Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({
            lanes: { turns: { concurrency: wedgedThreadIds.length } },
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(wedgedStarted);
          yield* outbox.enqueue([
            {
              id: "effect:outbox-hung-starts:other",
              commandId: CommandId.make("command:outbox-hung-starts:other"),
              threadId: otherThreadId,
              request: {
                type: "provider-turn.start",
                runId: RunId.make("run:outbox-hung-starts:other"),
              },
            },
          ]);
          yield* outbox.notifyAvailable();

          const other = yield* Deferred.await(otherStarted).pipe(
            Effect.timeoutOption("1 hour"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 hour");
          assert.isTrue(
            Option.isSome(yield* Fiber.join(other)),
            "another thread's provider-turn.start never ran behind starts that never return",
          );
        }).pipe(
          Effect.provide(layerWorker),
          Effect.scoped,
          Effect.ensuring(
            Effect.forEach(
              [...wedgedThreadIds, otherThreadId],
              (threadId) =>
                outbox.cancelUnsettled({
                  threadId,
                  effectTypes: ["provider-turn.start"],
                  reason: "fixture complete",
                }),
              { discard: true },
            ).pipe(Effect.orDie),
          ),
        );
      }),
  );

  it.effect("runs control effects immediately when every turn slot and hard permit is wedged", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const key = "outbox-control-lane-isolation";
      const wedgedThreads = [0, 1].map((index) => ThreadId.make(`thread:${key}:wedged:${index}`));
      const controlThread = ThreadId.make(`thread:${key}:control`);
      const wedgedStarted = yield* Deferred.make<void>();
      const controlStarted = yield* Deferred.make<void>();
      const wedgedCount = yield* Ref.make(0);

      const layerWorker = makeWorkerLayer("control-lane-isolation-worker", outbox, (effect) =>
        effect.request.type === "provider-turn.interrupt"
          ? Deferred.succeed(controlStarted, undefined).pipe(Effect.asVoid)
          : Ref.updateAndGet(wedgedCount, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === wedgedThreads.length
                  ? Deferred.succeed(wedgedStarted, undefined)
                  : Effect.void,
              ),
              Effect.andThen(Effect.never),
            ),
      );

      yield* Effect.gen(function* () {
        yield* EffectWorker.runDaemonWithOptions({
          livenessPollIntervalMs: 10_000_000,
          lanes: {
            turns: { concurrency: 2, hardCap: 2, slotWait: Duration.seconds(30) },
          },
        }).pipe(Effect.forkScoped);
        yield* outbox.enqueue(
          wedgedThreads.map((threadId, index) => ({
            id: `effect:${key}:wedged:${index}`,
            commandId: CommandId.make(`command:${key}:wedged:${index}`),
            threadId,
            request: {
              type: "provider-turn.start" as const,
              runId: RunId.make(`run:${key}:wedged:${index}`),
            },
          })),
        );
        yield* outbox.notifyAvailable(["turns"], wedgedThreads.length);
        yield* Deferred.await(wedgedStarted);

        const interruptId = `effect:${key}:interrupt`;
        yield* outbox.enqueue([
          {
            id: interruptId,
            commandId: CommandId.make(`command:${key}:interrupt`),
            threadId: controlThread,
            request: {
              type: "provider-turn.interrupt",
              providerSessionId: ProviderSessionId.make(`provider-session:${key}`),
              providerThreadId: ProviderThreadId.make(`provider-thread:${key}`),
              providerTurnId: ProviderTurnId.make(`provider-turn:${key}`),
            },
          },
        ]);
        yield* outbox.notifyAvailable(["control"]);

        yield* Deferred.await(controlStarted);
        yield* outbox.awaitSettled(interruptId);
        assert.equal(Option.getOrThrow(yield* outbox.get(interruptId)).status, "succeeded");
      }).pipe(
        Effect.provide(layerWorker),
        Effect.scoped,
        Effect.ensuring(
          Effect.forEach(
            wedgedThreads,
            (threadId) =>
              outbox.cancelUnsettled({
                threadId,
                effectTypes: ["provider-turn.start"],
                reason: "fixture complete",
              }),
            { discard: true },
          ).pipe(Effect.orDie),
        ),
      );
    }),
  );

  it.effect(
    "preserves per-thread FIFO across lanes and wakes turns immediately when housekeeping settles",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const key = "outbox-cross-lane-wakeup";
        const threadId = ThreadId.make(`thread:${key}`);
        const captureStarted = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        const turnStarted = yield* Deferred.make<void>();

        const layerWorker = makeWorkerLayer("cross-lane-wakeup-worker", outbox, (effect) =>
          effect.request.type === "checkpoint.capture"
            ? Deferred.succeed(captureStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseCapture)),
              )
            : Deferred.succeed(turnStarted, undefined).pipe(Effect.asVoid),
        );

        yield* Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({
            livenessPollIntervalMs: 10_000_000,
          }).pipe(Effect.forkScoped);

          const turnEffectId = `effect:${key}:turn`;
          yield* outbox.enqueue([
            {
              id: `effect:${key}:capture`,
              commandId: CommandId.make(`command:${key}:capture`),
              threadId,
              request: {
                type: "checkpoint.capture",
                runId: RunId.make(`run:${key}:capture`),
                scopeId: CheckpointScopeId.make(`scope:${key}`),
              },
            },
            {
              id: turnEffectId,
              commandId: CommandId.make(`command:${key}:turn`),
              threadId,
              request: {
                type: "provider-turn.start",
                runId: RunId.make(`run:${key}:turn`),
              },
            },
          ]);
          yield* outbox.notifyAvailable(["housekeeping", "turns"]);

          yield* Deferred.await(captureStarted);
          assert.equal(Option.getOrThrow(yield* outbox.get(turnEffectId)).status, "pending");

          yield* Deferred.succeed(releaseCapture, undefined);
          yield* Deferred.await(turnStarted);
          yield* outbox.awaitSettled(turnEffectId);
          assert.equal(Option.getOrThrow(yield* outbox.get(turnEffectId)).status, "succeeded");
        }).pipe(Effect.provide(layerWorker), Effect.scoped);
      }),
  );

  it.effect(
    "bounds abandoned fibers at the lane hard cap and recovers as soon as a wedged turn is cancelled",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const key = "outbox-hard-cap-recovery";
        const threadIds = [0, 1, 2].map((index) => ThreadId.make(`thread:${key}:${index}`));
        const started = yield* Queue.unbounded<ThreadId>();
        const startedThird = yield* Deferred.make<void>();

        const layerWorker = makeWorkerLayer("hard-cap-recovery-worker", outbox, (effect) =>
          effect.threadId === threadIds[2]
            ? Deferred.succeed(startedThird, undefined).pipe(Effect.asVoid)
            : Queue.offer(started, effect.threadId).pipe(Effect.andThen(Effect.never)),
        );

        yield* Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({
            livenessPollIntervalMs: 10_000_000,
            lanes: {
              turns: { concurrency: 1, hardCap: 2, slotWait: Duration.seconds(5) },
            },
          }).pipe(Effect.forkScoped);

          yield* outbox.enqueue(
            threadIds.map((threadId, index) => ({
              id: `effect:${key}:${index}`,
              commandId: CommandId.make(`command:${key}:${index}`),
              threadId,
              request: {
                type: "provider-turn.start" as const,
                runId: RunId.make(`run:${key}:${index}`),
              },
            })),
          );
          yield* outbox.notifyAvailable(["turns"], threadIds.length);

          assert.equal(yield* Queue.take(started), threadIds[0]);
          assert.isFalse(yield* Deferred.isDone(startedThird));

          yield* TestClock.adjust(Duration.seconds(5));
          assert.equal(yield* Queue.take(started), threadIds[1]);
          assert.isFalse(yield* Deferred.isDone(startedThird));

          yield* TestClock.adjust(Duration.minutes(10));
          assert.isFalse(yield* Deferred.isDone(startedThird));

          const cancelled = yield* outbox.cancelUnsettled({
            threadId: threadIds[0]!,
            effectTypes: ["provider-turn.start"],
            reason: "user cancelled wedged turn",
          });
          yield* outbox.signalCancellations(cancelled);

          yield* Deferred.await(startedThird);
          yield* outbox.awaitSettled(`effect:${key}:2`);
        }).pipe(
          Effect.provide(layerWorker),
          Effect.scoped,
          Effect.ensuring(
            Effect.forEach(
              threadIds,
              (threadId) =>
                outbox.cancelUnsettled({
                  threadId,
                  effectTypes: ["provider-turn.start"],
                  reason: "fixture complete",
                }),
              { discard: true },
            ).pipe(Effect.orDie),
          ),
        );
      }),
  );

  it.effect("starts an agent's child threads past the slots of the agents above them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
        VALUES ('p','p','/p','[]','1','1')`;
      const subagentOf = (parentThreadId: string) => ({
        lineage: { parentThreadId, relationshipToParent: "subagent" },
      });
      const threads = {
        parent: {},
        remote: { launchedFrom: { threadId: "parent", environmentId: "elsewhere" } },
        fork: { lineage: { parentThreadId: "parent", relationshipToParent: "fork" } },
        unrelated: {},
        child: subagentOf("parent"),
        sibling: { launchedFrom: { threadId: "parent" } },
        grandchild: subagentOf("child"),
      };
      for (const [id, payload] of Object.entries(threads)) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
          VALUES (${id},'p','task','codex','default','default','1','1',${JSON.stringify(payload)})`;
      }
      const start = (id: string) =>
        outbox.enqueue([
          {
            id,
            commandId: CommandId.make(id),
            threadId: ThreadId.make(id),
            request: { type: "provider-turn.start", runId: RunId.make(id) },
          },
        ]);
      const claim = outbox
        .claimNext({ workerId: "w", lane: "turns" })
        .pipe(Effect.map((claimed) => Option.getOrUndefined(claimed)?.id));
      yield* start("parent");
      assert.equal(yield* claim, "parent");
      for (const id of ["remote", "fork", "unrelated", "child", "sibling"]) yield* start(id);
      assert.equal(yield* claim, "child");
      assert.isUndefined(yield* claim);
      yield* start("grandchild");
      assert.equal(yield* claim, "grandchild");
      yield* outbox.succeed({ effectId: "grandchild", workerId: "w" });
      yield* outbox.succeed({ effectId: "child", workerId: "w" });
      assert.equal(yield* claim, "sibling");
      assert.isUndefined(yield* claim);
    }).pipe(Effect.provide(withTurnLimit("1"))),
  );

  it.effect("runs a batch of 16 turn starts concurrently when the server allows 16", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const key = "outbox-swarm-batch";
      const batchSize = 16;
      const threadIds = Array.from({ length: batchSize }, (_, index) =>
        ThreadId.make(`thread:${key}:${index}`),
      );
      const startedCount = yield* Ref.make(0);
      const allStarted = yield* Deferred.make<void>();
      const releaseAll = yield* Deferred.make<void>();

      const layerWorker = makeWorkerLayer("swarm-batch-worker", outbox, () =>
        Ref.updateAndGet(startedCount, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count === batchSize ? Deferred.succeed(allStarted, undefined) : Effect.void,
          ),
          Effect.andThen(Deferred.await(releaseAll)),
        ),
      );

      yield* Effect.gen(function* () {
        yield* EffectWorker.runDaemonWithOptions().pipe(Effect.forkScoped);
        const effects = threadIds.map((threadId, index) => ({
          id: `effect:${key}:${index}`,
          commandId: CommandId.make(`command:${key}:${index}`),
          threadId,
          request: {
            type: "provider-turn.start" as const,
            runId: RunId.make(`run:${key}:${index}`),
          },
        }));
        yield* outbox.enqueue(effects);
        yield* outbox.notifyAvailable(["turns"], effects.length);

        yield* Deferred.await(allStarted);
        yield* Deferred.succeed(releaseAll, undefined);
        yield* Effect.forEach(effects, (effect) => outbox.awaitSettled(effect.id), {
          discard: true,
        });
      }).pipe(Effect.provide(layerWorker), Effect.scoped);
    }).pipe(Effect.provide(withTurnLimit("16"))),
  );

  it.effect(
    "persists shutdown continuation intent idempotently through the real projection store and event sink",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:shutdown-prepare");
        const runId = RunId.make("run:shutdown-prepare");
        const providerThreadId = ProviderThreadId.make("provider-thread:shutdown-prepare");
        const sessionId = ProviderSessionId.make("session:shutdown-prepare");
        const attemptId = RunAttemptId.make("attempt:shutdown-prepare");

        yield* sink.write({
          events: [
            threadCreatedEvent("event:shutdown-prepare:thread", makeThread(threadId, now)),
            {
              id: EventId.make("event:shutdown-prepare:session"),
              type: "provider-session.attached",
              threadId,
              occurredAt: now,
              payload: makeProviderSession(sessionId, now, { status: "running" }),
            },
            providerThreadUpdatedEvent(
              "event:shutdown-prepare:provider-thread",
              makeProviderThread(threadId, providerThreadId, now, {
                providerSessionId: sessionId,
                status: "active",
                nativeThreadRef: {
                  driver: TEST_PROVIDER_DRIVER,
                  nativeId: "saved-native-thread",
                  strength: "strong",
                },
              }),
            ),
            runEvent(
              "event:shutdown-prepare:run",
              "run.created",
              makeRun(threadId, runId, now, {
                providerThreadId,
                activeAttemptId: attemptId,
                status: "running",
              }),
            ),
            {
              id: EventId.make("event:shutdown-prepare:attempt"),
              type: "run-attempt.created",
              threadId,
              runId,
              occurredAt: now,
              payload: {
                id: attemptId,
                runId,
                attemptOrdinal: 1,
                providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
                providerThreadId,
                rootNodeId: NodeId.make("node:shutdown-prepare"),
                providerTurnId: ProviderTurnId.make("provider-turn:shutdown-prepare"),
                reason: "initial",
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make("event:shutdown-prepare:provider-turn"),
              type: "provider-turn.updated",
              threadId,
              runId,
              driver: TEST_PROVIDER_DRIVER,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make("provider-turn:shutdown-prepare"),
                providerThreadId,
                nodeId: NodeId.make("node:shutdown-prepare"),
                runAttemptId: attemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });

        assert.include(
          yield* projections.getRecoveryThreadIds("restart-continuations", { exclude: [] }),
          threadId,
        );
        const recovery = yield* ProviderRuntimeRecovery.make.pipe(
          Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
        );
        yield* recovery.prepareForShutdown;
        yield* recovery.prepareForShutdown;

        const effects = yield* outbox.listByCommandId(
          CommandId.make(`command:restart-prepare:${runId}`),
        );
        assert.lengthOf(effects, 1);
        assert.equal(effects[0]?.status, "pending");
        assert.deepEqual(effects[0]?.request, {
          type: "provider-runtime.continue",
          sourceRunId: runId,
          processLossCount: 0,
        });
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-runtime.continue"],
          reason: "fixture complete",
        });
      }),
  );

  it.effect(
    "gates restart continuations until activation and reconciles live vs durable effects on process loss",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const activationThread = ThreadId.make("thread:outbox-activation");
        const activationCommand = CommandId.make("command:outbox-activation");
        yield* outbox.enqueue([
          {
            id: "effect:outbox-activation-a-restart",
            commandId: activationCommand,
            threadId: activationThread,
            request: {
              type: "provider-runtime.continue",
              sourceRunId: RunId.make("run:outbox-activation"),
            },
          },
          {
            id: "effect:outbox-activation-b-cleanup",
            commandId: activationCommand,
            threadId: activationThread,
            request: { type: "terminal.cleanup" },
          },
        ]);

        const cleanup = Option.getOrThrow(
          yield* outbox.claimNext({ workerId: "recovery", excludeRestartContinuations: true }),
        );
        assert.equal(cleanup.request.type, "terminal.cleanup");
        yield* outbox.succeed({ effectId: cleanup.id, workerId: "recovery" });

        assert.isTrue(
          Option.isNone(
            yield* outbox.claimNext({ workerId: "recovery", excludeRestartContinuations: true }),
          ),
        );
        assert.equal(
          Option.getOrThrow(yield* outbox.get("effect:outbox-activation-a-restart")).status,
          "pending",
        );

        const resumed = Option.getOrThrow(yield* outbox.claimNext({ workerId: "activated" }));
        assert.equal(resumed.request.type, "provider-runtime.continue");
        yield* outbox.succeed({ effectId: resumed.id, workerId: "activated" });

        const reclaimCommand = CommandId.make("command:outbox-reclaim");
        yield* outbox.enqueue([
          {
            id: "effect:outbox-reclaim-a-provider-start",
            commandId: reclaimCommand,
            threadId: ThreadId.make("thread:outbox-reclaim-start"),
            request: { type: "provider-turn.start", runId: RunId.make("run:outbox-reclaim") },
          },
          {
            id: "effect:outbox-reclaim-b-cleanup",
            commandId: reclaimCommand,
            threadId: ThreadId.make("thread:outbox-reclaim-cleanup"),
            request: { type: "terminal.cleanup" },
          },
        ]);
        assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "crashed-worker" })));
        assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "crashed-worker" })));
        assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, {
          cancelled: 1,
          requeued: 1,
        });
        assert.equal(
          Option.getOrThrow(yield* outbox.get("effect:outbox-reclaim-a-provider-start")).status,
          "cancelled",
        );

        const reclaimed = Option.getOrThrow(
          yield* outbox.claimNext({ workerId: "recovery-worker" }),
        );
        assert.equal(reclaimed.request.type, "terminal.cleanup");
        assert.equal(reclaimed.attemptCount, 2);
        yield* outbox.succeed({ effectId: reclaimed.id, workerId: "recovery-worker" });
      }),
  );
});
