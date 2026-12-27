import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as LaunchCompletionWatchService from "./LaunchCompletionWatchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { makeRun } from "../../testkit/PersistenceFixtures.ts";

const projectId = ProjectId.make("project:launch-watch");
const callerId = ThreadId.make("thread:caller");
const childId = ThreadId.make("thread:child");
const firstRunId = RunId.make("run:child:1");
const secondRunId = RunId.make("run:child:2");
const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));

interface WaitCall {
  readonly threadId: ThreadId;
  readonly runId: RunId | undefined;
  readonly timeoutMs: number | undefined;
  readonly untilDelegatedWorkSettled: boolean | undefined;
}

function makeHarness(input: {
  readonly archivedAt?: DateTime.Utc | null;
  readonly deletedAt?: DateTime.Utc | null;
  readonly waitCalls: Queue.Queue<WaitCall>;
  readonly dispatched: Queue.Queue<CommandId>;
  readonly waitOutcome: Deferred.Deferred<ThreadManagement.ThreadManagementWaitResult>;
}) {
  const layerThreads = Layer.succeed(
    ThreadManagement.ThreadManagementService,
    ThreadManagement.ThreadManagementService.of({
      getThreadShell: (id: ThreadId) =>
        Effect.succeed(
          id === callerId
            ? {
                ...liveThreadShell(callerId),
                archivedAt: input.archivedAt ?? null,
                deletedAt: input.deletedAt ?? null,
              }
            : null,
        ),
      waitForThread: (waitInput: {
        readonly threadId: ThreadId;
        readonly runId?: RunId;
        readonly timeoutMs?: number;
        readonly untilDelegatedWorkSettled?: boolean;
      }) =>
        Queue.offer(input.waitCalls, {
          threadId: waitInput.threadId,
          runId: waitInput.runId,
          timeoutMs: waitInput.timeoutMs,
          untilDelegatedWorkSettled: waitInput.untilDelegatedWorkSettled,
        }).pipe(Effect.andThen(Deferred.await(input.waitOutcome))),
      dispatch: (command: { readonly commandId: CommandId }) =>
        Queue.offer(input.dispatched, command.commandId).pipe(Effect.as({} as never)),
    } as unknown as ThreadManagement.ThreadManagementService["Service"]),
  );

  return Layer.provide(LaunchCompletionWatchService.layer, layerThreads);
}

describe("LaunchCompletionWatchService", () => {
  it.effect("keeps pending watches across shutdown and delivers the notice once restored", () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-27T07:42:02.000Z");
      yield* TestClock.setTime(startMs);
      const now = DateTime.makeUnsafe(startMs);
      const sql = yield* SqlClient.SqlClient;
      const waitCalls = yield* Queue.unbounded<WaitCall>();
      const dispatched = yield* Queue.unbounded<CommandId>();
      const waitOutcome = yield* Deferred.make<ThreadManagement.ThreadManagementWaitResult>();
      const layerWatch = makeHarness({ waitCalls, dispatched, waitOutcome });

      const firstScope = yield* Scope.make();
      const firstCtx = yield* Layer.buildWithScope(layerWatch, firstScope);
      const firstService = yield* LaunchCompletionWatchService.LaunchCompletionWatchService.pipe(
        Effect.provideContext(firstCtx),
      );
      yield* firstService.watch({
        callerId,
        threadId: childId,
        projectId,
        runId: firstRunId,
        link: "[Child](t3://thread)",
      });

      // A duplicate watch keeps the original expiry and does not create a second row.
      yield* TestClock.adjust("5 seconds");
      yield* firstService.watch({
        callerId,
        threadId: childId,
        projectId,
        runId: firstRunId,
        link: "[Child](t3://thread)",
      });

      const firstWait = yield* Queue.take(waitCalls);
      assert.equal(firstWait.threadId, childId);
      assert.equal(firstWait.runId, firstRunId);
      assert.isTrue(firstWait.untilDelegatedWorkSettled);

      const rowsBeforeShutdown = yield* sql<{ readonly expires_at: string }>`
        SELECT expires_at FROM orchestration_v2_launch_completion_watches
      `;
      assert.equal(rowsBeforeShutdown.length, 1);

      // Simulate server shutdown before the child run settles.
      yield* Scope.close(firstScope, Effect.exit(Effect.void) as never);

      const rowsAfterShutdown = yield* sql<{ readonly expires_at: string }>`
        SELECT expires_at FROM orchestration_v2_launch_completion_watches
      `;
      assert.equal(rowsAfterShutdown.length, 1);
      assert.equal(rowsAfterShutdown[0]?.expires_at, rowsBeforeShutdown[0]?.expires_at);

      // Simulate restart: a new service instance restores the watch and sees ordinal:2 complete.
      const secondScope = yield* Scope.make();
      const secondCtx = yield* Layer.buildWithScope(layerWatch, secondScope);
      const secondService = yield* LaunchCompletionWatchService.LaunchCompletionWatchService.pipe(
        Effect.provideContext(secondCtx),
      );
      yield* secondService.restorePending;

      const restoredWait = yield* Queue.take(waitCalls);
      assert.equal(restoredWait.runId, firstRunId);
      assert.isTrue(restoredWait.untilDelegatedWorkSettled);
      assert.equal(restoredWait.timeoutMs, LaunchCompletionWatchService.NOTICE_WAIT_MS - 5_000);

      yield* Deferred.succeed(waitOutcome, {
        threadId: childId,
        run: makeRun(childId, firstRunId, now, { status: "cancelled", ordinal: 1 }),
        resultRun: makeRun(childId, secondRunId, now, {
          status: "completed",
          ordinal: 2,
          restartContinuationOfRunId: firstRunId,
        }),
        timedOut: false,
      });

      const commandId = yield* Queue.take(dispatched);
      assert.equal(commandId, CommandId.make(`server:launch-notice:here:${childId}:${firstRunId}`));

      yield* Effect.yieldNow;
      const rowsAfterDelivery = yield* sql`
        SELECT 1 FROM orchestration_v2_launch_completion_watches
      `;
      assert.equal(rowsAfterDelivery.length, 0);
      yield* Scope.close(secondScope, Effect.exit(Effect.void) as never);
    }).pipe(Effect.provide(layerDatabase)),
  );

  it.effect("drops expired watches and archived caller watches without waking", () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-27T07:42:02.000Z");
      yield* TestClock.setTime(startMs);
      const now = DateTime.makeUnsafe(startMs);
      const sql = yield* SqlClient.SqlClient;
      const waitCalls = yield* Queue.unbounded<WaitCall>();
      const dispatched = yield* Queue.unbounded<CommandId>();
      const waitOutcome = yield* Deferred.make<ThreadManagement.ThreadManagementWaitResult>();
      yield* Deferred.succeed(waitOutcome, {
        threadId: childId,
        run: makeRun(childId, firstRunId, now, { status: "completed", ordinal: 1 }),
        timedOut: false,
      });

      const expiredRunId = RunId.make("run:child:expired");
      yield* sql`
        INSERT INTO orchestration_v2_launch_completion_watches (
          thread_id, run_id, caller_thread_id, project_id, link, expires_at, created_at
        ) VALUES
          (${childId}, ${expiredRunId}, ${callerId}, ${projectId}, NULL, ${"2026-12-27T07:00:00.000Z"}, ${"2026-12-26T07:00:00.000Z"}),
          (${childId}, ${firstRunId}, ${callerId}, ${projectId}, NULL, ${"2026-12-28T07:42:02.000Z"}, ${"2026-12-27T07:42:02.000Z"})
      `;

      const scope = yield* Scope.make();
      const ctx = yield* Layer.buildWithScope(
        makeHarness({
          archivedAt: now,
          waitCalls,
          dispatched,
          waitOutcome,
        }),
        scope,
      );
      const service = yield* LaunchCompletionWatchService.LaunchCompletionWatchService.pipe(
        Effect.provideContext(ctx),
      );
      yield* service.restorePending;

      const wait = yield* Queue.take(waitCalls);
      assert.equal(wait.runId, firstRunId);
      assert.equal(yield* Queue.size(dispatched), 0);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const remaining = yield* sql`
        SELECT 1 FROM orchestration_v2_launch_completion_watches
      `;
      assert.equal(remaining.length, 0);
      yield* Scope.close(scope, Effect.exit(Effect.void) as never);
    }).pipe(Effect.provide(layerDatabase)),
  );
});
