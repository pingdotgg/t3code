import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { type OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as RoutineOutputs from "../routineTriggers/RoutineOutputs.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RoutineHooks from "./RoutineHooks.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

const routineInput = (fields: Record<string, unknown>) =>
  decodeUpsertInput({
    id: "scheduled-task:routine",
    title: "Morning digest",
    prompt: "Write the digest",
    enabled: true,
    schedule: { type: "fixed_time", timeOfDay: "09:00" },
    projectId: "project:bots",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    botId: "bot:digest",
    ...fields,
  });

interface Harness {
  readonly launches: Ref.Ref<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>;
  readonly hookCalls: Ref.Ref<ReadonlyArray<string>>;
  readonly runDueWork: Ref.Ref<Effect.Effect<void>>;
  readonly posts: Ref.Ref<ReadonlyArray<string>>;
  readonly sql: SqlClient.SqlClient;
}

/** The scheduler with mocked threads; the hooks record what they were called with. */
const withService = <A, E>(
  hooks: Partial<RoutineHooks.RoutineHooksShape>,
  body: (
    service: ScheduledTaskService.ScheduledTaskService["Service"],
    harness: Harness,
  ) => Effect.Effect<A, E>,
  runStatus: OrchestrationV2Run["status"] = "completed",
  answer?: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const posts = yield* Ref.make<ReadonlyArray<string>>([]);
    const targets = RoutineOutputs.makeOutputTargets();
    yield* targets.register({
      teamRelayPost: (input) => Ref.update(posts, (all) => [...all, input.text]),
    });
    const launches = yield* Ref.make<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>([]);
    const hookCalls = yield* Ref.make<ReadonlyArray<string>>([]);
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const note = (call: string) => Ref.update(hookCalls, (calls) => [...calls, call]);
    const recordingHooks: RoutineHooks.RoutineHooksShape = {
      beforeRun: (input) =>
        note(`beforeRun:${input.task.id}`).pipe(
          Effect.andThen(
            hooks.beforeRun?.(input) ?? Effect.succeed<RoutineHooks.RoutineGate>({ _tag: "run" }),
          ),
        ),
      runDispatched: (input) => note(`runDispatched:${input.threadId}`),
      runFinished: (input) =>
        note(`runFinished:${input.status}`).pipe(
          Effect.andThen(hooks.runFinished?.(input) ?? Effect.succeed({})),
        ),
      enabledChanged: (input) =>
        note(`enabledChanged:${input.enabled}:${input.pause.by}:${input.pause.reason}`),
      removed: (input) => note(`removed:${input.reason}`),
    };
    const run = {
      id: RunId.make("run:routine"),
      status: runStatus,
    } as OrchestrationV2Run;
    let dispatchedMessageId = "";
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Ref.update(launches, (current) => [...current, input]).pipe(
            Effect.as({
              threadId: input.threadId ?? ThreadId.make("thread:launched"),
              resumed: false,
            } as never),
          ),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed({ projectId: "project:bots", deletedAt: null, archivedAt: null } as never),
        // Upstream's outcome watch finds the run through the dispatched message, then waits on it.
        getThreadEventSequence: () => Effect.succeed(0),
        streamStoredEventsFrom: () => Stream.never,
        getProjectThreadRecords: (_thread, _fields, filter) =>
          Effect.sync(() => {
            if (filter?.messageRoles?.includes("assistant") && answer !== undefined) {
              return {
                messages: [
                  {
                    id: "assistant:1",
                    role: "assistant",
                    text: answer,
                    streaming: false,
                    runId: run.id,
                    createdAt: DateTime.makeUnsafe("2026-07-01T00:31:00.000Z"),
                  },
                ],
              } as never;
            }
            const messageId = filter?.messageIds?.[0];
            if (messageId !== undefined) {
              dispatchedMessageId = messageId;
              return { messages: [{ id: messageId, runId: run.id }] } as never;
            }
            return {
              runs: [{ ...run, userMessageId: dispatchedMessageId }],
              turnItems: [],
              messages: [],
            } as never;
          }),
        waitForThread: () =>
          Effect.sync(
            () =>
              ({ run: { ...run, userMessageId: dispatchedMessageId }, timedOut: false }) as never,
          ),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.succeed(RoutineHooks.RoutineHooks, recordingHooks),
      Layer.succeed(RoutineOutputs.RoutineOutputTargets, targets),
    );
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* body(service, { launches, hookCalls, runDueWork, posts, sql });
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("keeps a routine's bot and zone across edits that omit them, and runs in that zone", () =>
  withService({}, (service) =>
    Effect.gen(function* () {
      // 09:30 in Tokyo, so today's 09:00 there has passed.
      yield* TestClock.setTime(Date.parse("2026-07-01T00:30:00.000Z"));
      const { task } = yield* service.upsert(yield* routineInput({ timeZone: "Asia/Tokyo" }));
      expect(task.botId).toBe("bot:digest");
      expect(task.timeZone).toBe("Asia/Tokyo");
      expect(task.nextRunAt).toBe("2026-07-02T00:00:00.000Z");

      const { botId: _bot, ...withoutBot } = yield* routineInput({});
      const { task: edited } = yield* service.upsert({ ...withoutBot, title: "Digest" });
      expect(edited.botId).toBe("bot:digest");
      expect(edited.timeZone).toBe("Asia/Tokyo");

      const { task: cleared } = yield* service.upsert({ ...withoutBot, botId: null });
      expect(cleared.botId).toBeUndefined();
    }),
  ),
);

it.effect("launches a routine's run in the thread, model and mode its bot gives", () =>
  withService(
    {
      beforeRun: () =>
        Effect.succeed({
          _tag: "run",
          launch: {
            threadId: ThreadId.make("thread:bot:routine"),
            modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" } as never,
            runtimeMode: "approval-required",
          },
        }),
    },
    (service, { launches, hookCalls }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-07-01T00:30:00.000Z"));
        yield* service.upsert(yield* routineInput({}));
        yield* service.runNow({ id: "scheduled-task:routine" as never });
        const [launch] = yield* Ref.get(launches);
        expect(launch?.threadId).toBe("thread:bot:routine");
        expect(launch?.modelSelection.model).toBe("claude-haiku-4-5");
        expect(launch?.runtimeMode).toBe("approval-required");
        expect(yield* Ref.get(hookCalls)).toContain("runDispatched:thread:bot:routine");
      }),
  ),
);

it.effect("refuses a routine run its bot refuses, without launching", () =>
  withService(
    {
      beforeRun: () => Effect.succeed({ _tag: "skip", reason: "The bot's daily budget is spent." }),
    },
    (service, { launches, runDueWork }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-07-01T08:59:00.000Z"));
        yield* service.upsert(yield* routineInput({ timeZone: "UTC" }));
        const manual = yield* Effect.flip(
          service.runNow({ id: "scheduled-task:routine" as never }),
        );
        expect(manual.message).toBe("The bot's daily budget is spent.");

        yield* TestClock.adjust("2 minutes");
        yield* Effect.flatten(Ref.get(runDueWork));
        expect(yield* Ref.get(launches)).toHaveLength(0);
        const [skipped] = (yield* service.list()).tasks;
        expect(skipped?.lastRunError).toBe("The bot's daily budget is spent.");
        expect(skipped?.nextRunAt).toBe("2026-07-02T09:00:00.000Z");
      }),
  ),
);

it.effect("deletes a routine once its last run is dispatched, and tells its bot", () =>
  withService({}, (service, { hookCalls, launches }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T00:30:00.000Z"));
      yield* service.upsert(yield* routineInput({ runsRemaining: 1 }));
      yield* service.runNow({ id: "scheduled-task:routine" as never });
      expect(yield* Ref.get(launches)).toHaveLength(1);
      expect((yield* service.list()).tasks).toHaveLength(0);
      expect(yield* Ref.get(hookCalls)).toContain("removed:runs_used");
    }),
  ),
);

it.effect("deletes an expired routine instead of running it", () =>
  withService({}, (service, { hookCalls, launches, runDueWork }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T08:00:00.000Z"));
      yield* service.upsert(
        yield* routineInput({ timeZone: "UTC", expiresAt: "2026-07-01T08:30:00.000Z" }),
      );
      yield* TestClock.adjust("61 minutes");
      yield* Effect.flatten(Ref.get(runDueWork));
      expect(yield* Ref.get(launches)).toHaveLength(0);
      expect((yield* service.list()).tasks).toHaveLength(0);
      expect(yield* Ref.get(hookCalls)).toContain("removed:expired");
    }),
  ),
);

it.effect("pauses a routine when its bot says a finished run should stop it", () =>
  withService(
    {
      runFinished: () =>
        Effect.succeed({ pause: { by: "system", reason: "repeated_failures" } as const }),
    },
    (service, { hookCalls }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-07-01T00:30:00.000Z"));
        yield* service.upsert(yield* routineInput({}));
        yield* service.runNow({ id: "scheduled-task:routine" as never });
        // The outcome watch runs in the background; its pause is the last thing it does.
        yield* TestClock.adjust("1 second");
        const [paused] = (yield* service.list()).tasks;
        expect(paused?.enabled).toBe(false);
        expect(yield* Ref.get(hookCalls)).toEqual(
          expect.arrayContaining([
            "runFinished:failed",
            "enabledChanged:false:system:repeated_failures",
          ]),
        );
      }),
    "failed",
  ),
);

it.effect("records who paused a routine", () =>
  withService({}, (service, { hookCalls }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T00:30:00.000Z"));
      yield* service.upsert(yield* routineInput({}));
      yield* service.setEnabled({ id: "scheduled-task:routine" as never, enabled: false });
      yield* service.setEnabled(
        { id: "scheduled-task:routine" as never, enabled: true },
        { by: "bot", reason: "resumed" },
      );
      expect(yield* Ref.get(hookCalls)).toEqual(
        expect.arrayContaining([
          "enabledChanged:false:person:paused",
          "enabledChanged:true:bot:resumed",
        ]),
      );
    }),
  ),
);

it.effect("posts nothing for a routine run that answers NO_ACTION, and records why", () =>
  withService(
    {},
    (service, { posts, sql }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-07-01T00:30:00.000Z"));
        yield* service.upsert(
          yield* routineInput({
            outputs: [{ type: "team_relay_post", botId: "bot:digest", groupId: "g1" }],
          }),
        );
        yield* service.runNow({ id: "scheduled-task:routine" as never });
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(posts)).toEqual([]);
        const rows = yield* sql<{ outcome: string; error: string | null }>`
          SELECT outcome, error FROM routine_output_delivery
        `;
        expect(rows).toEqual([{ outcome: "suppressed", error: "inbox is empty" }]);
      }),
    "completed",
    "NO_ACTION: inbox is empty",
  ),
);

it("reads a routine's silence only from a leading NO_ACTION", () => {
  expect(ScheduledTaskService.parseSilentRoutineReply("  NO_ACTION  ")).toEqual({
    silent: true,
    reason: "",
  });
  expect(ScheduledTaskService.parseSilentRoutineReply("NO_ACTION: all clear")).toEqual({
    silent: true,
    reason: "all clear",
  });
  expect(ScheduledTaskService.parseSilentRoutineReply("NO_ACTION\nquiet day")).toEqual({
    silent: true,
    reason: "quiet day",
  });
  for (const text of ["no_action", "NO_ACTIONS", "Done. NO_ACTION", "NO_ACTION please"]) {
    expect(ScheduledTaskService.parseSilentRoutineReply(text)).toEqual({ silent: false });
  }
});
