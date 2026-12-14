import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FfiRs from "ffi-rs";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as KeepAwake from "./KeepAwake.ts";
import {
  ES_CONTINUOUS,
  ES_CONTINUOUS_SYSTEM_REQUIRED,
  NativeBinding,
  holdWindowsSleepInhibitorNative,
} from "./windowsKeepAwake.ts";

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );

  it.effect(
    "acquires and releases SetThreadExecutionState natively on Windows and falls back cleanly on failure",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ readonly funcName: string; readonly flags: number }> = [];
        const acquireSeen = yield* Deferred.make<void>();
        const releaseSeen = yield* Deferred.make<void>();
        const mockBinding = {
          DataType: FfiRs.DataType,
          load: (input: {
            readonly funcName: string;
            readonly paramsValue?: ReadonlyArray<number>;
          }) => {
            const flags = input.paramsValue?.[0] ?? 0;
            calls.push({ funcName: input.funcName, flags });
            if (flags === ES_CONTINUOUS_SYSTEM_REQUIRED) {
              Deferred.doneUnsafe(acquireSeen, Effect.void);
              return ES_CONTINUOUS;
            }
            Deferred.doneUnsafe(releaseSeen, Effect.void);
            return ES_CONTINUOUS_SYSTEM_REQUIRED;
          },
        } as unknown as typeof FfiRs;

        const wanted = yield* Queue.unbounded<boolean>();
        yield* KeepAwake.holdWhileWanted(
          Stream.fromQueue(wanted),
          holdWindowsSleepInhibitorNative().pipe(Effect.asVoid),
          "60 seconds",
        ).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(NativeBinding, mockBinding),
          Effect.forkScoped,
        );

        yield* Queue.offer(wanted, true);
        yield* Deferred.await(acquireSeen);
        expect(calls).toEqual([
          { funcName: "SetThreadExecutionState", flags: ES_CONTINUOUS_SYSTEM_REQUIRED },
        ]);

        yield* Queue.offer(wanted, false);
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.await(releaseSeen);
        expect(calls).toEqual([
          { funcName: "SetThreadExecutionState", flags: ES_CONTINUOUS_SYSTEM_REQUIRED },
          { funcName: "SetThreadExecutionState", flags: ES_CONTINUOUS },
        ]);

        // Unavailable binding and Win32 failure (0) return false without calling release.
        expect(
          yield* holdWindowsSleepInhibitorNative().pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(NativeBinding, null),
          ),
        ).toBe(false);

        const failedCalls: Array<number> = [];
        const failingBinding = {
          DataType: FfiRs.DataType,
          load: (input: { readonly paramsValue?: ReadonlyArray<number> }) => {
            failedCalls.push(input.paramsValue?.[0] ?? 0);
            return 0;
          },
        } as unknown as typeof FfiRs;
        expect(
          yield* holdWindowsSleepInhibitorNative().pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(NativeBinding, failingBinding),
          ),
        ).toBe(false);
        expect(failedCalls).toEqual([ES_CONTINUOUS_SYSTEM_REQUIRED]);
      }),
  );
});

it.effect(
  "pull request watches keep the machine awake only while checks run on a live thread",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-09-01T00:00:00.000Z";
      const insertThread = (
        id: string,
        watch: object | undefined,
        options: { source?: string; archived?: boolean; deleted?: boolean } = {},
      ) =>
        sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${id}, 'project-1', ${id}, 'codex', 'full-access', 'default', ${at}, ${at},
            ${options.archived ? at : null}, ${options.deleted ? at : null},
            ${JSON.stringify({
              pullRequests: [
                {
                  host: "github.com",
                  repository: "acme/web",
                  number: 7,
                  source: options.source ?? "manual",
                  ...(watch === undefined ? {} : { watch }),
                },
              ],
            })}
          )
        `;

      yield* insertThread("unwatched", undefined);
      yield* insertThread("waiting-on-review", { checksPending: false });
      yield* insertThread("archived", { checksPending: true }, { archived: true });
      yield* insertThread("deleted", { checksPending: true }, { deleted: true });
      yield* insertThread("dismissed", { checksPending: true }, { source: "stack-dismissed" });
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES ('not-json', 'project-1', 'not-json', 'codex', 'full-access', 'default',
        ${at}, ${at}, 'not json')`;
      expect(yield* KeepAwake.hasActiveWork).toBe(false);

      yield* insertThread("checks-unread", {});
      expect(yield* KeepAwake.hasActiveWork).toBe(true);
      yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'checks-unread'`;

      yield* insertThread("checks-running", { checksPending: true });
      expect(yield* KeepAwake.hasActiveWork).toBe(true);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a provider thread with background tasks still running keeps the machine awake", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertProviderThread = (id: string, pendingBackgroundTasks: ReadonlyArray<object>) =>
      sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES (
          ${id}, ${`thread-${id}`}, 'claudeAgent', 'idle', ${at},
          ${JSON.stringify({ status: "idle", pendingBackgroundTasks })}
        )
      `;

    yield* insertProviderThread("finished", []);
    // A background command the agent does not wait on is usually a dev server.
    yield* insertProviderThread("dev-server", [
      { kind: "command", taskId: "task-0", command: "vp run dev" },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    yield* insertProviderThread("awaited-command", [
      { kind: "command", taskId: "task-2", command: "sleep 240", awaited: true },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
    yield* sql`DELETE FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'awaited-command'`;
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    // A deleted thread's tasks are never cleared, since restart recovery skips deleted threads.
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, deleted_at, payload_json
    ) VALUES ('thread-deleted-owner', 'project-1', 'deleted', 'claudeAgent', 'full-access',
      'default', ${at}, ${at}, ${at}, '{}')`;
    yield* insertProviderThread("deleted-owner", [
      { kind: "subagent", taskId: "task-3", itemId: "item-3", runId: "run-3" },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    // The turn has ended (no run), but a Claude background subagent is still running.
    yield* insertProviderThread("background-agent", [
      {
        kind: "subagent",
        taskId: "task-1",
        itemId: "item-1",
        runId: "run-1",
        description: "Background agent",
      },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("only preparing, starting, and running runs keep the machine awake", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertRun = (id: string, ordinal: number, status: string) =>
      sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES (
          ${id}, 'thread-1', ${ordinal}, 'codex', ${status}, ${at}, '{}'
        )
      `;

    yield* insertRun("run-completed", 1, "completed");
    yield* insertRun("run-queued", 2, "queued");
    yield* insertRun("run-waiting", 3, "waiting");
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    for (const [index, status] of (["preparing", "starting", "running"] as const).entries()) {
      const id = `run-${status}`;
      yield* insertRun(id, 4 + index, status);
      expect(yield* KeepAwake.hasActiveWork).toBe(true);
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${id}`;
      expect(yield* KeepAwake.hasActiveWork).toBe(false);
    }
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
