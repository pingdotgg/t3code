import {
  CommandId,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as DueHint from "../../scheduling/DueHint.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  buildTransientRetryCommand,
  MAX_FAILURE_AGE_MS,
  transientFailureRecoveryDecision,
} from "./TransientFailureRecovery.ts";

const CLOCK_MARGIN_MS = 60_000;

/**
 * Keeps failed-run candidate sweeps off the rest of the runs table. Building it is one pass over
 * failed runs, so it runs at startup; a failed build delays recovery sweeps, not the server.
 */
const createFailedRunsIndex = (sql: SqlClient.SqlClient) =>
  sql`CREATE INDEX IF NOT EXISTS fork_transient_failure_runs_idx
    ON orchestration_v2_projection_runs(completed_at, thread_id)
    WHERE status = 'failed'`.pipe(
    Effect.as(true),
    Effect.catchCause((cause) =>
      Effect.logWarning("fork.transient-failure-recovery.index-failed", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

const affectsRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const nextAttemptId = random.uuidV4();
  let indexed = yield* createFailedRunsIndex(sql);
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("TransientFailureRecoveryWorker.sweep", { attributes: routineSpan })(
    function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      if (yield* due.isIdle(nowMs)) return;
      // Without the index the candidate read scans every run, so it waits for the build.
      if (!indexed) indexed = yield* createFailedRunsIndex(sql);
      if (!indexed) return;
      const readVersion = yield* due.version;
      const preferences = yield* settings.getSettings;
      const cutoffIso = DateTime.formatIso(
        DateTime.subtract(now, {
          milliseconds: MAX_FAILURE_AGE_MS + CLOCK_MARGIN_MS,
        }),
      );
      const candidates = yield* sql<{ readonly thread_id: ThreadId }>`
        SELECT run.thread_id
        FROM orchestration_v2_projection_runs run
        JOIN orchestration_v2_projection_threads t ON t.thread_id = run.thread_id
        WHERE run.status = 'failed' AND run.completed_at >= ${cutoffIso}
          AND t.deleted_at IS NULL`;
      let acted = false;
      let nextDueMs = Infinity;
      for (const thread_id of new Set(candidates.map((row) => row.thread_id))) {
        yield* Effect.gen(function* () {
          const projection = yield* projections.getThreadProjection(thread_id);
          if (
            !resolveProjectProviderInstanceEnabled(
              preferences,
              projection.thread.projectId,
              projection.thread.modelSelection.instanceId,
            )
          )
            return;
          const decision = transientFailureRecoveryDecision(projection, nowMs);
          if (decision.kind === "wait") nextDueMs = Math.min(nextDueMs, decision.dueAtMs);
          if (decision.kind === "dispatch") {
            acted = true;
            yield* threads.dispatch(
              buildTransientRetryCommand({
                threadId: thread_id,
                decision,
                commandId: CommandId.make(`${decision.messageId}:${yield* nextAttemptId}`),
              }),
            );
          }
        }).pipe(
          Effect.catchCause((cause) => {
            acted = true;
            return Effect.logWarning("fork.transient-failure-recovery.dispatch-failed", {
              threadId: thread_id,
              cause,
            });
          }),
        );
      }
      // A sweep that acted, or failed to, re-checks on the next tick.
      if (acted) return;
      yield* due.record(readVersion, nextDueMs, nowMs);
    },
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("transient-failure-recovery", sweep());
  }),
);
