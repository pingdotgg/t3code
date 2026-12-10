import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type BotRunId,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import {
  ThreadLaunchError,
  ThreadLaunchService,
} from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { BotDatabase } from "../BotDatabase.ts";
import {
  BotRegistry,
  BotRunService,
  TemplateLoader,
  TopicBus,
  botRunEnvForThread,
  layer,
} from "../contract/services.ts";

const manual = { kind: "manual", by: "user" } as const;
const probe = { kind: "template", templateId: "probe" } as const;
const page = { limit: 10 };

interface FixtureThread {
  projection: OrchestrationV2ThreadProjection;
  events: Queue.Queue<OrchestrationV2StoredEvent>;
  error: string | null;
  deleted: boolean;
}

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "dd782-" });
  const projects = new Map<ProjectId, string>();
  const threads = new Map<ThreadId, FixtureThread>();
  const launches: Array<{
    title: string;
    generateTitle: boolean | undefined;
    text: string | undefined;
    cwd: string | undefined;
    env: Record<string, string>;
  }> = [];
  const failLaunch = { value: false };
  const interrupted: ThreadId[] = [];
  const opened = yield* Queue.unbounded<ThreadId>();
  const folders = Layer.mock(ManagedProjectFolders)({
    namedProjectsRoot: home,
    ensureBotHomeProject: (botId) =>
      Effect.gen(function* () {
        const projectId = ProjectId.make(`bot:${botId}`);
        const homeDir = path.join(home, "bots", botId);
        yield* fs.makeDirectory(homeDir, { recursive: true }).pipe(Effect.orDie);
        projects.set(projectId, homeDir);
        return { projectId, homeDir };
      }),
  });
  const launchLayer = Layer.mock(ThreadLaunchService)({
    launch: (input) =>
      Effect.gen(function* () {
        if (input.threadId === undefined)
          return yield* Effect.die("Bot Run must allocate its thread");
        const threadId = input.threadId;
        expect(input.workspaceStrategy).toEqual({ type: "root" });
        expect(input.runtimeMode).toBe("auto");
        launches.push({
          title: input.title,
          generateTitle: input.generateTitle,
          text: input.initialMessage?.text,
          cwd: projects.get(input.projectId),
          env: botRunEnvForThread(threadId),
        });
        if (failLaunch.value) {
          return yield* new ThreadLaunchError({
            operation: "create-thread",
            projectId: input.projectId,
            commandId: input.commandId,
            cause: "fixture",
          });
        }
        const now = yield* DateTime.now;
        const run: OrchestrationV2Run = {
          id: RunId.make(`first:${threadId}`),
          ordinal: 1,
          threadId,
          providerInstanceId: input.modelSelection.instanceId,
          modelSelection: input.modelSelection,
          providerThreadId: null,
          rootNodeId: null,
          activeAttemptId: null,
          userMessageId: input.initialMessage?.messageId ?? MessageId.make("unbound"),
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };
        const projection = {
          thread: { id: threadId, projectId: input.projectId, deletedAt: null },
          runs: [run],
        } as unknown as OrchestrationV2ThreadProjection;
        const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
        threads.set(threadId, { projection, events, error: null, deleted: false });
        yield* Queue.offer(opened, threadId);
        return { threadId, projection, resumed: false };
      }),
  });
  const management = ThreadManagement.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (id) => Effect.sync(() => threads.get(id)!.projection),
          interruptRunFollowingRestart: (command) =>
            Effect.sync(() => {
              interrupted.push(command.threadId);
              const thread = threads.get(command.threadId)!;
              const run = { ...thread.projection.runs[0]!, status: "interrupted" } as const;
              thread.projection = { ...thread.projection, runs: [run] };
              return { run, dispatch: { sequence: 1, storedEvents: [] } };
            }),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated" && input.threadId !== undefined
              ? Stream.fromQueue(threads.get(input.threadId)!.events)
              : Stream.never,
          getThreadTitles: (ids) =>
            Effect.sync(() =>
              Object.fromEntries(
                ids
                  .filter((id) => threads.get(id)?.deleted === false)
                  .map((id) => [id, "Bot thread"]),
              ),
            ),
          getThreadShell: (id) =>
            Effect.sync(() => {
              const thread = threads.get(id);
              return thread === undefined
                ? null
                : ({ lastError: thread.error } as OrchestrationV2ThreadShell);
            }),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        ServerSettings.layerTest(),
        CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ),
    ),
  );
  const services = layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        launchLayer,
        management,
        folders,
        Layer.mock(ProviderInstanceRegistry)({ getInstance: () => Effect.undefined }),
        ServerConfig.layerTest(home, home),
      ),
    ),
  );
  const open = Effect.fnUntraced(function* () {
    const scope = yield* Scope.make();
    const stop = Scope.close(scope, Exit.void);
    yield* Effect.addFinalizer(() => stop);
    const context = yield* Layer.buildWithScope(services, scope);
    return { context, stop };
  });
  const { context, stop } = yield* open();
  const endThread = (
    id: ThreadId,
    status: ThreadManagement.ThreadManagementTerminalRunStatus,
    reason?: string,
  ) =>
    Effect.gen(function* () {
      const thread = threads.get(id)!;
      const completedAt = yield* DateTime.now;
      const run = { ...thread.projection.runs[0]!, status, completedAt };
      thread.projection = { ...thread.projection, runs: [run] };
      thread.error = reason ?? null;
      yield* Queue.offer(thread.events, {
        sequence: 1,
        event: {
          type: "run.updated",
          id: EventId.make(`event:${id}`),
          threadId: id,
          runId: run.id,
          occurredAt: completedAt,
          payload: run,
        },
      } as OrchestrationV2StoredEvent);
    });
  return {
    home,
    fs,
    path,
    launches,
    failLaunch,
    threads,
    context,
    endThread,
    interrupted,
    opened,
    open,
    stop,
  };
});

const withFixture = <A, E, R>(
  test: (harness: Effect.Success<typeof fixture>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const harness = yield* fixture;
    return yield* test(harness).pipe(Effect.provide(harness.context));
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const terminal = (runs: BotRunService["Service"], id: BotRunId) =>
  runs.subscribe().pipe(
    Stream.filter((run) => run.id === id && run.outcome.status !== "running"),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );

const dailySchedule = Effect.fnUntraced(function* () {
  const registry = yield* BotRegistry;
  const bot = yield* registry.create(
    {
      name: "Daily schedule",
      from: { kind: "manual", prompt: "Check status" },
      schedules: [{ cron: "0 3 * * *", prompt: "Daily check" }],
    },
    { kind: "user" },
  );
  const schedule = bot.schedules[0]!;
  yield* registry.setScheduleEnabled(bot.id, schedule.id, true);
  yield* registry.setEnabled(bot.id, true);
  return { bot, schedule };
});

const scheduleDay = (day: number, hour: number) =>
  DateTime.formatIso(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 12, day, hour },
      {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      },
    ),
  );
const beforeDue = () => TestClock.setTime(Date.parse(scheduleDay(9, 2)));

it.effect("S7 restores the original 60-minute timeout after a restart at minute 59", () =>
  withFixture(({ open, stop, interrupted }) =>
    Effect.gen(function* () {
      const registry = yield* BotRegistry;
      const runs = yield* BotRunService;
      const bot = yield* registry.create(
        { name: "Timeout", from: { kind: "manual", prompt: "Check status" } },
        { kind: "user" },
      );
      const run = yield* runs.trigger(bot.id, manual);
      yield* TestClock.adjust("59 minutes");
      expect((yield* runs.get(run.id)).outcome.status).toBe("running");
      expect(interrupted).toEqual([]);
      yield* stop;

      const restarted = yield* open();
      yield* Effect.gen(function* () {
        const recovered = yield* BotRunService;
        expect((yield* recovered.get(run.id)).startedAt).toBe(run.startedAt);
        yield* TestClock.adjust("59 seconds");
        expect((yield* recovered.get(run.id)).outcome.status).toBe("running");
        expect(interrupted).toEqual([]);
        yield* TestClock.adjust("1 second");
        expect(yield* recovered.get(run.id)).toMatchObject({
          endedAt: DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(run.startedAt), { minutes: 60 }),
          ),
          outcome: { status: "timed_out" },
        });
        expect(interrupted).toEqual([run.threadId]);
      }).pipe(Effect.provide(restarted.context));
    }),
  ),
);

it.effect("S8 catches up once after downtime, then follows the next cron occurrence", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ open, stop, launches, opened, endThread }) =>
        Effect.gen(function* () {
          const { bot, schedule } = yield* dailySchedule();
          yield* TestClock.adjust(0);
          const sql = yield* BotDatabase;
          expect(
            yield* sql`SELECT next_due_at FROM bot_schedules WHERE id = ${schedule.id}`,
          ).toEqual([{ next_due_at: scheduleDay(9, 3) }]);
          yield* stop;
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 5)));
          const restarted = yield* open();
          yield* Effect.gen(function* () {
            const runs = yield* BotRunService;
            const registry = yield* BotRegistry;
            yield* Queue.take(opened);
            const [run] = yield* runs.listForBot(bot.id, page);
            expect(run).toMatchObject({
              trigger: { kind: "schedule", dueAt: scheduleDay(9, 3) },
              startedAt: scheduleDay(9, 5),
            });
            expect(launches).toHaveLength(1);
            expect(yield* registry.list()).toMatchObject([
              {
                schedules: [
                  {
                    nextDueAt: scheduleDay(10, 3),
                    lastResult: { status: "running", runId: run!.id },
                  },
                ],
              },
            ]);
            const finished = yield* terminal(runs, run!.id);
            yield* runs.finish(run!.id, "Daily check");
            yield* endThread(run!.threadId!, "completed");
            yield* Fiber.join(finished);
            expect(yield* registry.list()).toMatchObject([
              {
                schedules: [{ lastResult: { status: "succeeded" } }],
              },
            ]);
            yield* TestClock.setTime(Date.parse(scheduleDay(10, 3)));
            yield* Queue.take(opened);
            expect(launches).toHaveLength(2);
            expect(yield* runs.listForBot(bot.id, page)).toHaveLength(2);
          }).pipe(Effect.provide(restarted.context));
        }),
      ),
    ),
  ),
);

it.effect("pausing a Bot skips due times and resumes only its enabled Schedule", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ opened }) =>
        Effect.gen(function* () {
          const registry = yield* BotRegistry;
          const runs = yield* BotRunService;
          const bot = yield* registry.create(
            {
              name: "Daily checks",
              from: { kind: "manual", prompt: "Check status" },
              schedules: [
                { cron: "0 3 * * *", prompt: "Check the queue" },
                { cron: "0 3 * * *", prompt: "Check the archive" },
              ],
            },
            { kind: "user" },
          );
          const [active, inactive] = bot.schedules;
          yield* registry.setScheduleEnabled(bot.id, active!.id, true);
          yield* registry.setEnabled(bot.id, true);
          yield* TestClock.adjust(0);
          yield* registry.setEnabled(bot.id, false);
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 5)));
          expect(yield* runs.listForBot(bot.id, page)).toEqual([]);
          expect(yield* registry.list()).toMatchObject([
            {
              status: "disabled",
              schedules: [
                { id: active!.id, enabled: true, nextDueAt: null },
                { id: inactive!.id, enabled: false, nextDueAt: null },
              ],
            },
          ]);

          yield* registry.setEnabled(bot.id, true);
          yield* TestClock.adjust(0);
          expect(yield* runs.listForBot(bot.id, page)).toEqual([]);
          const nextDueAt = scheduleDay(10, 3);
          expect(yield* registry.list()).toMatchObject([
            {
              status: "enabled",
              schedules: [
                { id: active!.id, enabled: true, nextDueAt },
                { id: inactive!.id, enabled: false, nextDueAt: null },
              ],
            },
          ]);
          yield* TestClock.setTime(Date.parse(nextDueAt));
          yield* Queue.take(opened);
          expect(yield* runs.listForBot(bot.id, page)).toMatchObject([
            { trigger: { kind: "schedule", scheduleId: active!.id, dueAt: nextDueAt } },
          ]);
          expect((yield* registry.list())[0]?.schedules[1]?.lastResult).toBeNull();
        }),
      ),
    ),
  ),
);

it.effect("S9 rejects manual triggers and records skipped scheduled triggers while busy", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ launches }) =>
        Effect.gen(function* () {
          const { bot, schedule } = yield* dailySchedule();
          const runs = yield* BotRunService;
          const registry = yield* BotRegistry;
          const sql = yield* BotDatabase;
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 2)) + 59 * 60_000);
          const run = yield* runs.trigger(bot.id, manual);
          const [busy] = yield* Effect.all(
            [Effect.flip(runs.trigger(bot.id, manual)), TestClock.adjust("1 minute")],
            { concurrency: 2 },
          );
          expect(busy).toMatchObject({ _tag: "BotBusyError", message: "上一轮仍在运行" });
          const skipped = { status: "skipped", dueAt: scheduleDay(9, 3), reason: "上一轮仍在运行" };
          const [row] = yield* sql<{ last_result_json: string }>`
        SELECT last_result_json FROM bot_schedules WHERE id = ${schedule.id}
      `;
          expect(JSON.parse(row!.last_result_json)).toEqual(skipped);
          expect(yield* registry.list()).toMatchObject([{ schedules: [{ lastResult: skipped }] }]);
          expect(yield* runs.listForBot(bot.id, page)).toEqual([run]);
          expect(launches).toHaveLength(1);
        }),
      ),
    ),
  ),
);

it.effect(
  "S3/S11/S17/S18 use the launch snapshot, preserve the first finish and reject late writes",
  () =>
    withFixture(({ fs, path, launches, threads, endThread }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const templates = yield* TemplateLoader;
        const bus = yield* TopicBus;
        const bot = yield* registry.create(
          {
            from: probe,
            credentialRefs: ["GSC_TOKEN"],
            allowedTopics: ["example.topic"],
          },
          { kind: "user" },
        );
        yield* registry.setEnabled(bot.id, true);
        const template = yield* templates.load("probe");
        const first = yield* runs.trigger(bot.id, manual, "Run input");
        expect(first).toMatchObject({ threadState: "opened", templateVersion: template.version });
        const threadId = first.threadId!;
        const promptFile = path.join(template.dir, "prompt.md");
        expect(launches[0]).toMatchObject({
          title: "Probe",
          generateTitle: true,
          text: [template.soul, template.prompt, "Run input"].join("\n\n"),
          env: { REFRESH_BOT_RUN_ID: first.id },
        });
        expect(yield* Effect.flip(runs.trigger(bot.id, manual))).toMatchObject({
          _tag: "BotBusyError",
        });
        expect(yield* runs.listForBot(bot.id, page)).toHaveLength(1);
        yield* fs.writeFileString(promptFile, "Updated template prompt.");
        const receipt = yield* runs.start(first.id);
        expect(receipt).toEqual({
          botRunId: first.id,
          homeDir: launches[0]?.cwd,
          memoryFile: path.join(receipt.homeDir, "MEMORY.md"),
          templateDir: template.dir,
          templateVersion:
            template.version.kind === "digest" ? template.version.sha256 : template.version.sha,
          credentialRefs: ["GSC_TOKEN"],
          allowedTopics: ["example.topic"],
          input: "Run input",
        });
        expect(yield* fs.readDirectory(receipt.homeDir)).toEqual([]);

        const source = { kind: "bot_run", botId: bot.id, botRunId: first.id } as const;
        yield* bus.emit(source, { topic: "example.topic", payload: { original: true } });
        yield* runs.finish(first.id, "First summary");
        yield* runs.finish(first.id, "Ignored summary");
        expect((yield* runs.get(first.id)).outcome).toEqual({ status: "running" });
        const finished = yield* terminal(runs, first.id);
        yield* endThread(threadId, "completed");
        yield* Fiber.join(finished);
        const succeeded = yield* runs.get(first.id);
        expect(succeeded).toMatchObject({
          threadId,
          threadState: "opened",
          templateVersion: template.version,
          outputCount: 1,
          outcome: { status: "succeeded", summary: "First summary" },
        });
        expect(botRunEnvForThread(threadId)).toEqual({});
        for (const rejection of [
          Effect.flip(runs.finish(first.id, "Late summary")),
          Effect.flip(runs.start(first.id)),
          Effect.flip(bus.emit(source, { topic: "example.topic", payload: { late: true } })),
        ]) {
          const rejected = yield* rejection;
          expect(rejected).toMatchObject({ _tag: "BotRunEndedError", message: "Run 已结束" });
        }
        expect(yield* runs.get(first.id)).toEqual(succeeded);
        expect(yield* bus.read("example.topic", page)).toHaveLength(1);

        threads.get(threadId)!.deleted = true;
        const dueAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const second = yield* runs.trigger(
          bot.id,
          { kind: "schedule", scheduleId: bot.schedules[0]!.id, dueAt },
          "Scheduled input",
        );
        const updated = yield* templates.load("probe");
        expect(updated.version).not.toEqual(template.version);
        expect(second.templateVersion).toEqual(updated.version);
        expect(launches[1]?.text).toBe(
          [
            template.soul,
            "Updated template prompt.",
            bot.schedules[0]!.prompt,
            "Scheduled input",
          ].join("\n\n"),
        );
        expect(yield* runs.listForBot(bot.id, page)).toContainEqual({
          ...succeeded,
          threadState: "deleted",
        });
      }),
    ),
);

it.effect.each(["missing template", "unsupported provider", "launch failure"] as const)(
  "S4/S18 records %s immediately without an open thread",
  (failure) =>
    withFixture(({ fs, failLaunch, launches }) =>
      Effect.gen(function* () {
        const bot = yield* BotRegistry.use((registry) =>
          registry.create({ from: probe }, { kind: "user" }),
        );
        const runs = yield* BotRunService;
        switch (failure) {
          case "missing template": {
            const template = yield* TemplateLoader.use((loader) => loader.load("probe"));
            yield* fs.rename(template.dir, `${template.dir}.removed`);
            break;
          }
          case "unsupported provider": {
            const sql = yield* BotDatabase;
            const model = JSON.stringify({
              instanceId: ProviderInstanceId.make("cursor"),
              model: "fixture",
            });
            yield* sql`UPDATE bots SET model_selection_json = ${model} WHERE id = ${bot.id}`;
            break;
          }
          case "launch failure":
            failLaunch.value = true;
            break;
        }
        const first = yield* runs.trigger(bot.id, manual);
        const reasons = {
          "missing template": "Template 缺失",
          "unsupported provider": "这个模型暂不支持 Bot",
          "launch failure": "failed during create-thread",
        };
        expect(first).toMatchObject({
          threadId: null,
          threadState: "not_started",
          outcome: { status: "errored", reason: expect.stringContaining(reasons[failure]) },
        });
        expect(yield* runs.get(first.id)).toEqual(first);
        expect(yield* runs.listForBot(bot.id, page)).toEqual([first]);
        expect(launches).toHaveLength(failure === "launch failure" ? 1 : 0);
        expect((yield* runs.trigger(bot.id, manual)).id).not.toBe(first.id);
      }),
    ),
);

it.effect.each([false, true])(
  "S5 judges the 60-second window (finish at 59 seconds: %s)",
  (finish) =>
    withFixture(({ endThread }) =>
      Effect.gen(function* () {
        const bot = yield* BotRegistry.use((registry) =>
          registry.create({ from: probe }, { kind: "user" }),
        );
        const runs = yield* BotRunService;
        const run = yield* runs.trigger(bot.id, manual);
        const ended = yield* terminal(runs, run.id);
        yield* endThread(run.threadId!, "completed");
        yield* TestClock.adjust("59 seconds");
        expect((yield* runs.get(run.id)).outcome).toEqual({ status: "running" });
        if (finish) {
          yield* runs.finish(run.id, "In time");
        } else {
          yield* TestClock.adjust("1 second");
        }
        yield* Fiber.join(ended);
        expect((yield* runs.get(run.id)).outcome).toEqual(
          finish ? { status: "succeeded", summary: "In time" } : { status: "silent_failure" },
        );
      }),
    ),
);

it.effect.each(["failed", "interrupted", "cancelled", "rolled_back"] as const)(
  "S6 treats %s as errored even when finish has arrived",
  (status) =>
    withFixture(({ endThread }) =>
      Effect.gen(function* () {
        const bot = yield* BotRegistry.use((registry) =>
          registry.create({ from: probe }, { kind: "user" }),
        );
        const runs = yield* BotRunService;
        const run = yield* runs.trigger(bot.id, manual);
        yield* runs.finish(run.id, "Submitted before the failure");
        const ended = yield* terminal(runs, run.id);
        const reason = status === "failed" ? "Provider rejected the prompt" : undefined;
        yield* endThread(run.threadId!, status, reason);
        yield* Fiber.join(ended);
        expect((yield* runs.get(run.id)).outcome).toEqual({
          status: "errored",
          reason: reason ?? `Thread: ${status}`,
        });
      }),
    ),
);
