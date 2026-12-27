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
import * as SqlError from "effect/sql/SqlError";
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

interface DispatchedCommand {
  readonly commandId: CommandId;
  readonly text: string;
  readonly notification?: {
    readonly outcome?: string;
  };
}

function makeObservedSqlLayer(options: {
  readonly deleted: Queue.Queue<void>;
  readonly failInsert?: boolean;
  readonly failSelectOnce?: { value: boolean };
  readonly failExpiredDelete?: boolean;
}) {
  return Layer.effect(
    SqlClient.SqlClient,
    Effect.map(SqlClient.SqlClient, (realSql) => {
      const wrapped = new Proxy(realSql, {
        apply(target, thisArg, argArray) {
          const strings = argArray[0] as TemplateStringsArray | undefined;
          if (strings === undefined) return Reflect.apply(target, thisArg, argArray);
          const query = strings[0] ?? "";
          if (
            options.failInsert &&
            query.includes("INSERT OR IGNORE INTO orchestration_v2_launch_completion_watches")
          ) {
            return Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.UnknownError({ cause: "insert failed" }),
              }),
            );
          }
          if (
            options.failSelectOnce?.value &&
            query.includes("SELECT thread_id, run_id, caller_thread_id")
          ) {
            options.failSelectOnce.value = false;
            return Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.UnknownError({ cause: "select failed" }),
              }),
            );
          }
          const result = realSql(strings, ...argArray.slice(1));
          if (query.includes("DELETE FROM orchestration_v2_launch_completion_watches")) {
            if (options.failExpiredDelete && argArray[2] === RunId.make("run:child:expired")) {
              return Effect.fail(
                new SqlError.SqlError({
                  reason: new SqlError.UnknownError({ cause: "delete failed" }),
                }),
              );
            }
            return result.pipe(Effect.tap(() => Queue.offer(options.deleted, undefined)));
          }
          return result;
        },
      });
      return wrapped;
    }),
  );
}

function makeHarness(input: {
  readonly archivedAt?: DateTime.Utc | null;
  readonly deletedAt?: DateTime.Utc | null;
  readonly waitCalls: Queue.Queue<WaitCall>;
  readonly dispatched: Queue.Queue<DispatchedCommand>;
  readonly waitOutcome: Deferred.Deferred<ThreadManagement.ThreadManagementWaitResult>;
  readonly deleted: Queue.Queue<void>;
  readonly failInsert?: boolean;
  readonly failSelectOnce?: { value: boolean };
  readonly failExpiredDelete?: boolean;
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
      dispatch: (command: DispatchedCommand) =>
        Queue.offer(input.dispatched, command).pipe(Effect.as({} as never)),
    } as unknown as ThreadManagement.ThreadManagementService["Service"]),
  );

  return LaunchCompletionWatchService.layer.pipe(
    Layer.provide(
      Layer.merge(
        layerThreads,
        makeObservedSqlLayer({
          deleted: input.deleted,
          ...(input.failInsert === undefined ? {} : { failInsert: input.failInsert }),
          ...(input.failSelectOnce === undefined ? {} : { failSelectOnce: input.failSelectOnce }),
          ...(input.failExpiredDelete === undefined
            ? {}
            : { failExpiredDelete: input.failExpiredDelete }),
        }),
      ),
    ),
  );
}

describe("LaunchCompletionWatchService", () => {
  it.effect("keeps pending watches across shutdown and delivers the notice once restored", () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-27T07:42:02.000Z");
      yield* TestClock.setTime(startMs);
      const now = DateTime.makeUnsafe(startMs);
      const sql = yield* SqlClient.SqlClient;
      const waitCalls = yield* Queue.unbounded<WaitCall>();
      const dispatched = yield* Queue.unbounded<DispatchedCommand>();
      const deleted = yield* Queue.unbounded<void>();
      const waitOutcome = yield* Deferred.make<ThreadManagement.ThreadManagementWaitResult>();
      const layerWatch = makeHarness({ waitCalls, dispatched, waitOutcome, deleted });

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

      const command = yield* Queue.take(dispatched);
      assert.equal(
        command.commandId,
        CommandId.make(`server:launch-notice:here:${childId}:${firstRunId}`),
      );
      assert.equal(command.notification?.outcome, "completed");
      assert.include(command.text, "ended: completed");

      yield* Queue.take(deleted);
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
      const dispatched = yield* Queue.unbounded<DispatchedCommand>();
      const deleted = yield* Queue.unbounded<void>();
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
          deleted,
        }),
        scope,
      );
      const service = yield* LaunchCompletionWatchService.LaunchCompletionWatchService.pipe(
        Effect.provideContext(ctx),
      );
      yield* service.restorePending;

      const wait = yield* Queue.take(waitCalls);
      assert.equal(wait.runId, firstRunId);
      // Both the expired row and the archived-caller row must be deleted.
      yield* Queue.take(deleted);
      yield* Queue.take(deleted);
      assert.equal(yield* Queue.size(dispatched), 0);
      const remaining = yield* sql`
        SELECT 1 FROM orchestration_v2_launch_completion_watches
      `;
      assert.equal(remaining.length, 0);
      yield* Scope.close(scope, Effect.exit(Effect.void) as never);
    }).pipe(Effect.provide(layerDatabase)),
  );

  it.effect("starts live waiter when persistence fails and retries failed restore", () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-27T07:42:02.000Z");
      yield* TestClock.setTime(startMs);
      const now = DateTime.makeUnsafe(startMs);
      const sql = yield* SqlClient.SqlClient;
      const waitCalls = yield* Queue.unbounded<WaitCall>();
      const dispatched = yield* Queue.unbounded<DispatchedCommand>();
      const deleted = yield* Queue.unbounded<void>();
      const waitOutcome = yield* Deferred.make<ThreadManagement.ThreadManagementWaitResult>();
      yield* Deferred.succeed(waitOutcome, {
        threadId: childId,
        run: makeRun(childId, firstRunId, now, { status: "completed", ordinal: 1 }),
        timedOut: false,
      });

      // Failed INSERT still registers the live waiter in memory.
      const insertFailScope = yield* Scope.make();
      const insertFailCtx = yield* Layer.buildWithScope(
        makeHarness({ waitCalls, dispatched, waitOutcome, deleted, failInsert: true }),
        insertFailScope,
      );
      const insertFailService =
        yield* LaunchCompletionWatchService.LaunchCompletionWatchService.pipe(
          Effect.provideContext(insertFailCtx),
        );
      yield* insertFailService.watch({
        callerId,
        threadId: childId,
        projectId,
        runId: firstRunId,
        link: undefined,
      });
      const liveWait = yield* Queue.take(waitCalls);
      assert.equal(liveWait.runId, firstRunId);
      const liveCommand = yield* Queue.take(dispatched);
      assert.equal(liveCommand.notification?.outcome, "completed");
      yield* Queue.take(deleted);
      yield* Scope.close(insertFailScope, Effect.exit(Effect.void) as never);

      // Failed SELECT schedules a retry; failed delete of an expired row does not block live rows.
      const expiredRunId = RunId.make("run:child:expired");
      yield* sql`
        INSERT INTO orchestration_v2_launch_completion_watches (
          thread_id, run_id, caller_thread_id, project_id, link, expires_at, created_at
        ) VALUES
          (${childId}, ${expiredRunId}, ${callerId}, ${projectId}, NULL, ${"2026-12-27T07:00:00.000Z"}, ${"2026-12-26T07:00:00.000Z"}),
          (${childId}, ${firstRunId}, ${callerId}, ${projectId}, NULL, ${"2026-12-28T07:42:02.000Z"}, ${"2026-12-27T07:42:02.000Z"})
      `;
      const failSelectOnce = { value: true };
      const retryScope = yield* Scope.make();
      const retryCtx = yield* Layer.buildWithScope(
        makeHarness({
          waitCalls,
          dispatched,
          waitOutcome,
          deleted,
          failSelectOnce,
          failExpiredDelete: true,
        }),
        retryScope,
      );
      const retryService = yield* LaunchCompletionWatchService.LaunchCompletionWatchService.pipe(
        Effect.provideContext(retryCtx),
      );
      yield* retryService.restorePending;
      assert.equal(yield* Queue.size(waitCalls), 0);

      yield* TestClock.adjust("5 seconds");
      const retriedWait = yield* Queue.take(waitCalls);
      assert.equal(retriedWait.runId, firstRunId);
      const retriedCommand = yield* Queue.take(dispatched);
      assert.equal(retriedCommand.notification?.outcome, "completed");
      yield* Queue.take(deleted);
      yield* Scope.close(retryScope, Effect.exit(Effect.void) as never);
    }).pipe(Effect.provide(layerDatabase)),
  );
});
