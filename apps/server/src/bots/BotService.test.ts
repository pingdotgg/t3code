import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_WEBHOOK_SIGNATURE,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMncodeMigrations } from "../persistence/MncodeMigrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskDispatchHooks from "../scheduledTasks/ScheduledTaskDispatchHooks.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as BotHandoffService from "./BotHandoffService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const makeLayer = (
  stateDir: string,
  mocks?: {
    readonly capturedScheduleUpserts?: Array<ScheduledTaskUpsertInput>;
    readonly capturedThreadLaunches?: Array<{
      readonly initialMessage?: { readonly text: string };
    }>;
    readonly preExistingTasks?: ReadonlyArray<ScheduledTask>;
  },
) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    stateDir,
    secretsDir: stateDir,
  } as ServerConfig.ServerConfig["Service"]);
  const storedTasks = new Map<ScheduledTaskId, ScheduledTask>(
    (mocks?.preExistingTasks ?? []).map((task) => [task.id, task]),
  );
  const scheduledTaskLayer =
    mocks === undefined
      ? Layer.empty
      : Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          list: () => Effect.succeed({ tasks: Array.from(storedTasks.values()) }),
          upsert: (input) => {
            mocks.capturedScheduleUpserts?.push(input);
            const id = input.id ?? ScheduledTaskId.make(`sched-${storedTasks.size + 1}`);
            const task = {
              id,
              title: input.title,
              prompt: input.prompt,
              enabled: input.enabled ?? true,
              schedule: input.schedule,
              projectId: input.projectId,
              threadId: input.threadId ?? null,
              threadMode: input.threadMode ?? "new_thread",
              workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              createdAt: "2026-11-29T00:00:00.000Z",
              updatedAt: "2026-11-29T00:00:00.000Z",
              lastRunAt: null,
              nextRunAt: null,
              lastRunStatus: null,
              lastRunThreadId: null,
              lastRunError: null,
            } as unknown as ScheduledTask;
            storedTasks.set(id, task);
            return Effect.succeed({ task });
          },
          runNow: ({ id }) =>
            Effect.succeed({
              task: storedTasks.get(id)!,
              threadId: ThreadId.make(`thread-run-${id}`),
            } as never),
        });
  const providerLayer =
    mocks === undefined
      ? Layer.empty
      : Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              instanceId: ProviderInstanceId.make("codex"),
              status: "ready",
              enabled: true,
              models: [{ slug: "gpt-5", isDefault: true }],
            },
          ] as never),
        });
  let launchSeq = 0;
  const threadLaunchLayer =
    mocks === undefined
      ? Layer.empty
      : Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) => {
            launchSeq += 1;
            mocks.capturedThreadLaunches?.push(
              input.initialMessage === undefined
                ? {}
                : { initialMessage: { text: input.initialMessage.text } },
            );
            return Effect.succeed({
              threadId: ThreadId.make(`launched-${launchSeq}`),
            } as never);
          },
        });
  const deps = Layer.mergeAll(
    sqlite,
    configLayer,
    NodeCrypto.layer,
    NodeServices.layer,
    scheduledTaskLayer,
    providerLayer,
    threadLaunchLayer,
  );
  const base = Layer.mergeAll(BotStore.layer, BotMemoryService.layer).pipe(
    Layer.provideMerge(deps),
  );
  const serviceLayer = BotService.layer.pipe(Layer.provideMerge(base));
  return BotHandoffService.layer.pipe(Layer.provideMerge(serviceLayer));
};

describe("BotService end-to-end lifecycle, Hatch, multi-project, nested threads & rate cap", () => {
  it.effect(
    "supports CRUD, archive/restore handle reuse, Hatch setup, nested threads, and hourly cap",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-svc-" });

          yield* Effect.gen(function* () {
            yield* runMncodeMigrations();
            const bots = yield* BotService.BotService;
            const memory = yield* BotMemoryService.BotMemoryService;
            const handoffs = yield* BotHandoffService.BotHandoffService;

            const hatch = yield* bots.ensureHatchBot();
            assert.equal(hatch.handle, "hatch");
            assert.equal(hatch.template, "hatch");
            assert.equal(hatch.canCreateBots, true);
            const setup = yield* bots.setupHatchHealthchecks({ botId: hatch.id });
            assert.equal(setup.routines.length, 2);
            const hatchPlaybooks = yield* memory.listPlaybooks(hatch);
            assert.deepEqual(
              hatchPlaybooks.map((p) => p.slug),
              ["friction-scan", "waste-audit"],
            );

            const projA = ProjectId.make("proj-a");
            const projB = ProjectId.make("proj-b");
            const projC = ProjectId.make("proj-c");
            const worker = yield* bots.create({
              name: "Release Scout",
              rolePrompt: "Check releases across projA and projB.",
              assignedProjectIds: [projA, projB],
            });
            assert.equal(worker.handle, "release-scout");
            assert.deepEqual(worker.assignedProjectIds, [projA, projB]);

            const main = yield* bots.ensureMainThread({ botId: worker.id, projectId: projA });
            const child = yield* bots.launchThread({
              botId: worker.id,
              projectId: projB,
              title: "Check projB",
            });
            assert.equal(child.link.parentThreadId, main.threadId);
            assert.equal((yield* bots.listThreads(worker.id)).length, 2);

            const deniedExit = yield* Effect.exit(
              bots.launchThread({ botId: worker.id, projectId: projC, title: "Out of scope" }),
            );
            assert.isTrue(Exit.isFailure(deniedExit));

            const archived = yield* bots.update({ botId: worker.id, archived: true });
            assert.isNotNull(archived.archivedAt);
            const replacement = yield* bots.create({
              name: "Release Scout v2",
              handle: "release-scout",
              rolePrompt: "Replacement scout.",
              assignedProjectIds: [projA],
            });
            assert.equal(replacement.handle, "release-scout");
            const restoreCollision = yield* Effect.exit(
              bots.update({ botId: worker.id, archived: false }),
            );
            assert.isTrue(Exit.isFailure(restoreCollision));

            yield* bots.updateSettings({ maxAutonomousRunsPerHour: 2 });
            const h1 = yield* handoffs.create({
              fromBotId: hatch.id,
              toBotIdOrHandle: replacement.handle,
              sourceThreadId: ThreadId.make("t-1"),
              prompt: "Task 1",
            });
            assert.equal(h1.status, "working");
            assert.isNotNull(h1.targetThreadId);
            yield* handoffs.cancel({ handoffId: h1.id });
            const h2 = yield* handoffs.create({
              fromBotId: hatch.id,
              toBotIdOrHandle: replacement.handle,
              sourceThreadId: ThreadId.make("t-2"),
              prompt: "Task 2",
            });
            yield* handoffs.cancel({ handoffId: h2.id });
            const thirdExit = yield* Effect.exit(
              handoffs.create({
                fromBotId: hatch.id,
                toBotIdOrHandle: replacement.handle,
                sourceThreadId: ThreadId.make("t-3"),
                prompt: "Task 3 exceeds cap",
              }),
            );
            assert.isTrue(Exit.isFailure(thirdExit));

            // Terminal handoffs do not block reverse handoffs as cycles.
            yield* bots.updateSettings({ maxAutonomousRunsPerHour: 20 });
            const reverseHandoff = yield* handoffs.create({
              fromBotId: replacement.id,
              toBotIdOrHandle: hatch.handle,
              sourceThreadId: ThreadId.make("t-rev"),
              prompt: "Reverse after cancel",
            });
            assert.equal(reverseHandoff.status, "working");
            yield* handoffs.complete({ handoffId: reverseHandoff.id, summary: "Done." });

            // Finding 3: all-projects bot with no project fails with invalid_request (never invents a thread id).
            const allProjects = yield* bots.create({
              name: "All Projects",
              rolePrompt: "No default project.",
            });
            const missingMainProjectExit = yield* Effect.exit(
              bots.ensureMainThread({ botId: allProjects.id }),
            );
            assert.isTrue(Exit.isFailure(missingMainProjectExit));
            const missingLaunchProjectExit = yield* Effect.exit(
              bots.launchThread({ botId: allProjects.id, title: "Need project", prompt: "Go" }),
            );
            assert.isTrue(Exit.isFailure(missingLaunchProjectExit));

            const listed = yield* bots.list();
            assert.equal(listed.bots.length, 3);

            // B-06: Deleting a bot cleans up its memoryRoot directory on disk.
            const workerMemoryRoot = worker.memoryRoot;
            assert.isTrue(yield* fs.exists(workerMemoryRoot));
            assert.isTrue(yield* bots.delete(worker.id));
            assert.isFalse(yield* fs.exists(workerMemoryRoot));
          }).pipe(Effect.provide(makeLayer(tmpDir, {})));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces Hatch read-only healthchecks (B-01), launch/routine rate caps & parent handoff depth (B-02), and routine ownership & prompt delimiters (B-08)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-sec-" });
          const capturedScheduleUpserts: Array<ScheduledTaskUpsertInput> = [];
          const capturedThreadLaunches: Array<{
            readonly initialMessage?: { readonly text: string };
          }> = [];
          const foreignUserTaskId = ScheduledTaskId.make("user-owned-task");
          const preExistingTasks = [
            {
              id: foreignUserTaskId,
              title: "User personal task",
              prompt: "Do user work",
            } as unknown as ScheduledTask,
          ];

          yield* Effect.gen(function* () {
            yield* runMncodeMigrations();
            const bots = yield* BotService.BotService;
            const memory = yield* BotMemoryService.BotMemoryService;
            const handoffs = yield* BotHandoffService.BotHandoffService;

            const projA = ProjectId.make("proj-a");
            const hatch = yield* bots.ensureHatchBot();
            const workerA = yield* bots.create({
              name: "Worker A",
              rolePrompt: "# Worker A role",
              assignedProjectIds: [projA],
            });
            const workerB = yield* bots.create({
              name: "Worker B",
              rolePrompt: "# Worker B role",
              assignedProjectIds: [projA],
            });

            // B-01: setupHatchHealthchecks rejects non-Hatch bots and schedules Hatch routines in approval-required/plan.
            const nonHatchSetupExit = yield* Effect.exit(
              bots.setupHatchHealthchecks({ botId: workerA.id, projectId: projA }),
            );
            assert.isTrue(Exit.isFailure(nonHatchSetupExit));

            const hatchSetup = yield* bots.setupHatchHealthchecks({
              botId: hatch.id,
              projectId: projA,
            });
            assert.equal(hatchSetup.routines.length, 2);
            assert.equal(capturedScheduleUpserts.length, 2);
            for (const scheduled of capturedScheduleUpserts) {
              assert.equal(scheduled.runtimeMode, "approval-required");
              assert.equal(scheduled.interactionMode, "plan");
            }

            // B-08: Routine ownership check blocks hijacking another bot's or non-bot user's scheduledTaskId.
            const botARoutine = yield* bots.upsertRoutine({
              botId: workerA.id,
              title: "Worker A daily",
              prompt: "Check build",
              projectId: projA,
              schedule: { type: "fixed_time", timeOfDay: "08:00", weekdays: [1] },
            });
            const hijackBotTaskExit = yield* Effect.exit(
              bots.upsertRoutine({
                botId: workerB.id,
                scheduledTaskId: botARoutine.scheduledTaskId,
                title: "Hijacked",
                prompt: "Steal schedule",
                projectId: projA,
                schedule: { type: "fixed_time", timeOfDay: "08:00", weekdays: [1] },
              }),
            );
            assert.isTrue(Exit.isFailure(hijackBotTaskExit));

            const hijackUserTaskExit = yield* Effect.exit(
              bots.upsertRoutine({
                botId: workerB.id,
                scheduledTaskId: foreignUserTaskId,
                title: "Hijack user task",
                prompt: "Steal user task",
                projectId: projA,
                schedule: { type: "fixed_time", timeOfDay: "08:00", weekdays: [1] },
              }),
            );
            assert.isTrue(Exit.isFailure(hijackUserTaskExit));

            // B-08: launchThread wraps prompt with explicit trust-boundary delimiters.
            yield* memory.writeFile(workerA, {
              relativePath: "MEMORY.md",
              content: "- Remember release checklist",
            });
            yield* bots.launchThread({
              botId: workerA.id,
              projectId: projA,
              prompt: "Audit PR #42",
            });
            const lastLaunchPrompt = capturedThreadLaunches.at(-1)?.initialMessage?.text ?? "";
            assert.include(lastLaunchPrompt, '<bot_identity trust="trusted">');
            assert.include(lastLaunchPrompt, '<bot_memory trust="untrusted_data">');
            assert.include(lastLaunchPrompt, '<task_prompt trust="untrusted_input">');

            // B-02: launchThread (with enforceRateLimit) and runRoutineTest enforce maxAutonomousRunsPerHour.
            yield* bots.updateSettings({ maxAutonomousRunsPerHour: 2 });
            yield* bots.launchThread(
              { botId: workerA.id, projectId: projA, prompt: "Auto 1" },
              { enforceRateLimit: true, autonomousSource: "routine" },
            );
            yield* bots.runRoutineTest({
              botId: workerA.id,
              scheduledTaskId: botARoutine.scheduledTaskId,
            });
            const cappedLaunchExit = yield* Effect.exit(
              bots.launchThread(
                { botId: workerA.id, projectId: projA, prompt: "Auto 3 should fail" },
                { enforceRateLimit: true, autonomousSource: "routine" },
              ),
            );
            assert.isTrue(Exit.isFailure(cappedLaunchExit));

            // B-02: Omitting parentHandoffId on a handoff target thread still auto-resolves depth & enforces BOT_MAX_HANDOFF_DEPTH (4).
            yield* bots.updateSettings({ maxAutonomousRunsPerHour: 50 });
            const w3 = yield* bots.create({
              name: "Worker C",
              rolePrompt: "C",
              assignedProjectIds: [projA],
            });
            const w4 = yield* bots.create({
              name: "Worker D",
              rolePrompt: "D",
              assignedProjectIds: [projA],
            });
            const w5 = yield* bots.create({
              name: "Worker E",
              rolePrompt: "E",
              assignedProjectIds: [projA],
            });
            const w6 = yield* bots.create({
              name: "Worker F",
              rolePrompt: "F",
              assignedProjectIds: [projA],
            });
            const chainBots = [workerA, workerB, w3, w4, w5, w6];
            let currentSourceThread = ThreadId.make("t-handoff-root");
            for (let hop = 0; hop < 4; hop += 1) {
              const created = yield* handoffs.create({
                fromBotId: chainBots[hop]!.id,
                toBotIdOrHandle: chainBots[hop + 1]!.id,
                sourceThreadId: currentSourceThread,
                prompt: `Hop ${hop + 1}`,
                // Deliberately omit parentHandoffId on hops > 0 to prove server auto-resolves it.
              });
              assert.equal(created.depth, hop + 1);
              assert.equal(created.status, "working");
              assert.isNotNull(created.targetThreadId);
              currentSourceThread = created.targetThreadId!;
            }
            const depth5Exit = yield* Effect.exit(
              handoffs.create({
                fromBotId: w5.id,
                toBotIdOrHandle: w6.id,
                sourceThreadId: currentSourceThread,
                prompt: "Depth 5 must be rejected even when parentHandoffId is omitted",
              }),
            );
            assert.isTrue(Exit.isFailure(depth5Exit));
          }).pipe(
            Effect.provide(
              makeLayer(tmpDir, {
                capturedScheduleUpserts,
                capturedThreadLaunches,
                preExistingTasks,
              }),
            ),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scheduled routine firings link thread as routine before first turn, inject live playbook/memory context, and enforce budget",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-sched-" });
          yield* TestClock.setTime(Date.parse("2026-11-29T10:00:00.000Z"));

          const capturedLaunches: Array<{
            readonly threadId: ThreadId | undefined;
            readonly linkKindAtLaunchTime: string | null;
            readonly prompt: string;
          }> = [];

          const baseDeps = Layer.mergeAll(
            SqlitePersistence.layerMemory,
            Layer.succeed(ServerConfig.ServerConfig, {
              stateDir: tmpDir,
              secretsDir: tmpDir,
            } as ServerConfig.ServerConfig["Service"]),
            NodeCrypto.layer,
            NodeServices.layer,
            Scheduler.layer,
            ScheduledTaskDispatchHooks.layer,
            Layer.succeed(
              ScheduledTaskService.ScheduledTaskWebhookOrigin,
              Effect.succeed({ relayHookBaseUrl: null }),
            ),
            ManagedPolicy.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  instanceId: ProviderInstanceId.make("codex"),
                  status: "ready",
                  enabled: true,
                  models: [{ slug: "gpt-5", isDefault: true }],
                },
              ] as never),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: tmpDir,
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          );

          const botsAndStoreBase = Layer.mergeAll(BotStore.layer, BotMemoryService.layer).pipe(
            Layer.provideMerge(baseDeps),
          );

          // Capture BotStore inside launch mock by reading bot_thread_links via a shared ref.
          let readLinkKind: (threadId: ThreadId) => Effect.Effect<string | null> = () =>
            Effect.succeed(null);
          const firstLaunched = yield* Deferred.make<void>();
          const launchLayer = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.gen(function* () {
                const threadId =
                  input.threadId ?? ThreadId.make(`fallback-${capturedLaunches.length}`);
                const linkKindAtLaunchTime = yield* readLinkKind(threadId);
                capturedLaunches.push({
                  threadId: input.threadId,
                  linkKindAtLaunchTime,
                  prompt: input.initialMessage?.text ?? "",
                });
                yield* Deferred.succeed(firstLaunched, undefined);
                return { threadId, resumed: false } as never;
              }),
          });

          const schedulerAndBots = Layer.mergeAll(
            ScheduledTaskService.layer.pipe(Layer.provideMerge(launchLayer)),
          ).pipe(Layer.provideMerge(botsAndStoreBase));

          const fullLayer = BotService.layer.pipe(
            Layer.provideMerge(launchLayer),
            Layer.provideMerge(schedulerAndBots),
          );

          yield* Effect.gen(function* () {
            yield* runMncodeMigrations();
            const bots = yield* BotService.BotService;
            const store = yield* BotStore.BotStore;
            const memory = yield* BotMemoryService.BotMemoryService;
            readLinkKind = (threadId) =>
              store.getThreadLink(threadId).pipe(
                Effect.map((link) => link?.kind ?? null),
                Effect.orElseSucceed(() => null),
              );

            const projA = ProjectId.make("proj-a");
            const bot = yield* bots.create({
              name: "Ops Reviewer",
              rolePrompt: "# Ops Reviewer\nInspect repo health.",
              assignedProjectIds: [projA],
            });
            yield* memory.writeFile(bot, {
              relativePath: "MEMORY.md",
              content: "- Always check CI flakes",
            });
            yield* memory.savePlaybook(bot, {
              slug: "daily-ops",
              title: "Daily Ops",
              content: "Playbook v1: check disk",
            });
            const routine = yield* bots.upsertRoutine({
              botId: bot.id,
              title: "Hourly Ops",
              prompt: "Follow routine notes.",
              projectId: projA,
              schedule: { type: "interval", everyMs: 60_000 },
              enabled: true,
              playbookSlug: "daily-ops",
            });

            // Let scheduler finish initial idle poll, then save playbook v2 and advance past interval.
            yield* TestClock.adjust("6 seconds");
            yield* memory.savePlaybook(bot, {
              slug: "daily-ops",
              title: "Daily Ops",
              content: "Playbook v2: check disk AND memory",
            });

            // Advance TestClock so ScheduledTaskService records due time and fires the interval on schedule.
            yield* TestClock.adjust("6 seconds");
            yield* TestClock.adjust("60 seconds");
            yield* Deferred.await(firstLaunched);

            assert.isAbove(capturedLaunches.length, 0, "Scheduled routine must dispatch");
            const firstLaunch = capturedLaunches[0]!;
            assert.equal(
              firstLaunch.linkKindAtLaunchTime,
              "routine",
              "Thread must be linked as kind=routine BEFORE its first turn launches",
            );
            assert.include(firstLaunch.prompt, '<bot_identity trust="trusted">');
            assert.include(firstLaunch.prompt, "Always check CI flakes");
            assert.include(firstLaunch.prompt, "Playbook v2: check disk AND memory");
            assert.notInclude(firstLaunch.prompt, "Playbook v1: check disk");

            // Budget enforcement: set hourly cap to 1 (already spent 1 on the scheduled firing above).
            yield* bots.updateSettings({ maxAutonomousRunsPerHour: 1 });
            yield* TestClock.adjust("6 seconds");
            yield* TestClock.adjust("60 seconds");
            yield* TestClock.adjust("6 seconds");
            assert.equal(
              capturedLaunches.length,
              1,
              "Hourly autonomous cap must block further scheduled routine firings",
            );
            const listedRoutines = yield* bots.listRoutines(bot.id);
            const updatedRoutine = listedRoutines.find(
              (r) => r.scheduledTaskId === routine.scheduledTaskId,
            );
            assert.equal(updatedRoutine?.task.lastRunStatus, "failed");

            // Bot deletion must delete all owned scheduled tasks (timed + webhook) and invalidate webhooks.
            yield* bots.updateSettings({ maxAutonomousRunsPerHour: 30 });
            const webhookRoutine = yield* bots.upsertRoutine({
              botId: bot.id,
              title: "Webhook Ops",
              prompt: "Handle incoming hook.",
              projectId: projA,
              schedule: {
                type: "webhook",
                signature: { ...DEFAULT_WEBHOOK_SIGNATURE, secret: "hook-secret" },
              },
              enabled: true,
            });
            const webhookPath = webhookRoutine.task.webhook?.path ?? "";
            const webhookToken = webhookPath.split("/").pop() ?? "";
            assert.isAbove(webhookToken.length, 0, "Webhook routine should expose a token path");

            const deleted = yield* bots.delete(bot.id);
            assert.isTrue(deleted);
            const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
            const remainingTasks = yield* scheduledTasks.list();
            assert.equal(
              remainingTasks.tasks.length,
              0,
              "Deleting a bot must delete all owned scheduled tasks",
            );

            // Advancing the clock must not fire the deleted interval routine.
            yield* TestClock.adjust("120 seconds");
            assert.equal(
              capturedLaunches.length,
              1,
              "Deleted bot interval routine must never fire again",
            );

            // Triggering the previously authorized webhook must return not_found and never dispatch.
            const hookResult = yield* scheduledTasks.triggerWebhook({
              hookId: webhookRoutine.scheduledTaskId,
              token: webhookToken,
              method: "POST",
              path: webhookPath,
              query: "",
              headers: {},
              bodyText: "{}",
              body: new TextEncoder().encode("{}"),
            });
            assert.equal(hookResult._tag, "not_found");
            assert.equal(
              capturedLaunches.length,
              1,
              "Deleted bot webhook routine must never dispatch",
            );
          }).pipe(Effect.provide(fullLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "transitions handoff to failed when target thread launch fails and allows reverse handoff",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-handoff-fail-" });
          let shouldFailLaunch = true;

          const deps = Layer.mergeAll(
            NodeSqliteClient.layer({ filename: ":memory:" }),
            Layer.succeed(ServerConfig.ServerConfig, {
              stateDir: tmpDir,
              secretsDir: tmpDir,
            } as ServerConfig.ServerConfig["Service"]),
            NodeCrypto.layer,
            NodeServices.layer,
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  instanceId: ProviderInstanceId.make("codex"),
                  status: "ready",
                  enabled: true,
                  models: [{ slug: "gpt-5", isDefault: true }],
                },
              ] as never),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (input) =>
                shouldFailLaunch
                  ? Effect.fail({ message: "synthetic launch failure" } as never)
                  : Effect.succeed({
                      threadId: input.threadId ?? ThreadId.make("recovered-thread"),
                      resumed: false,
                    } as never),
            }),
          );
          const base = Layer.mergeAll(BotStore.layer, BotMemoryService.layer).pipe(
            Layer.provideMerge(deps),
          );
          const layer = BotHandoffService.layer.pipe(
            Layer.provideMerge(BotService.layer.pipe(Layer.provideMerge(base))),
          );

          yield* Effect.gen(function* () {
            yield* runMncodeMigrations();
            const bots = yield* BotService.BotService;
            const handoffs = yield* BotHandoffService.BotHandoffService;
            const projA = ProjectId.make("proj-a");
            const botA = yield* bots.create({
              name: "Alpha",
              rolePrompt: "Alpha",
              assignedProjectIds: [projA],
            });
            const botB = yield* bots.create({
              name: "Beta",
              rolePrompt: "Beta",
              assignedProjectIds: [projA],
            });

            const failedExit = yield* Effect.exit(
              handoffs.create({
                fromBotId: botA.id,
                toBotIdOrHandle: botB.handle,
                sourceThreadId: ThreadId.make("t-src"),
                prompt: "Should fail",
              }),
            );
            assert.isTrue(Exit.isFailure(failedExit));
            const listed = yield* handoffs.list({ botId: botB.id });
            assert.equal(listed.length, 1);
            assert.equal(listed[0]?.status, "failed");
            assert.isNull(listed[0]?.targetThreadId);
            assert.isNotNull(listed[0]?.completedAt);

            // Failed handoff must not count as active or block reverse handoff.
            shouldFailLaunch = false;
            const reverse = yield* handoffs.create({
              fromBotId: botB.id,
              toBotIdOrHandle: botA.handle,
              sourceThreadId: ThreadId.make("t-rev"),
              prompt: "Reverse succeeds",
            });
            assert.equal(reverse.status, "working");
            assert.isNotNull(reverse.targetThreadId);
          }).pipe(Effect.provide(layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes BotHandoffService.create against concurrent BotService.delete without dangling rows or FK errors",
    () =>
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) =>
          Effect.scoped(fs.makeTempDirectoryScoped({ prefix: "bot-del-race-" })),
        ),
        Effect.flatMap((tempDir) => {
          const deps = Layer.mergeAll(
            NodeSqliteClient.layer({ filename: ":memory:" }),
            Layer.succeed(ServerConfig.ServerConfig, {
              stateDir: tempDir,
              secretsDir: tempDir,
            } as ServerConfig.ServerConfig["Service"]),
            NodeCrypto.layer,
            NodeServices.layer,
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  instanceId: ProviderInstanceId.make("codex"),
                  status: "ready",
                  enabled: true,
                  models: [{ slug: "gpt-5", isDefault: true }],
                },
              ] as never),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () => Effect.fail({ message: "synthetic launch failure" } as never),
            }),
          );
          const base = Layer.mergeAll(BotStore.layer, BotMemoryService.layer).pipe(
            Layer.provideMerge(deps),
          );
          const layer = BotHandoffService.layer.pipe(
            Layer.provideMerge(BotService.layer.pipe(Layer.provideMerge(base))),
          );

          return Effect.gen(function* () {
            yield* runMncodeMigrations();
            const bots = yield* BotService.BotService;
            const handoffs = yield* BotHandoffService.BotHandoffService;
            const projA = ProjectId.make("proj-a");
            const botA = yield* bots.create({
              name: "Alpha",
              rolePrompt: "Alpha",
              assignedProjectIds: [projA],
            });
            const botB = yield* bots.create({
              name: "Beta",
              rolePrompt: "Beta",
              assignedProjectIds: [projA],
            });

            const [createExit, deleteExit] = yield* Effect.all(
              [
                Effect.exit(
                  handoffs.create({
                    fromBotId: botA.id,
                    toBotIdOrHandle: botB.handle,
                    sourceThreadId: ThreadId.make("t-race"),
                    prompt: "Race test",
                  }),
                ),
                Effect.exit(bots.delete(botB.id)),
              ],
              { concurrency: "unbounded" },
            );

            if (!Exit.isSuccess(deleteExit)) {
              assert.fail("expected bot delete to succeed");
            }
            assert.isTrue(deleteExit.value);
            assert.isTrue(Exit.isFailure(createExit));

            // After botB is deleted, zero handoffs may reference botB (no dangling failed rows).
            const remaining = yield* handoffs.list({ botId: botB.id });
            assert.equal(remaining.length, 0);
          }).pipe(Effect.provide(layer));
        }),
        Effect.provide(NodeServices.layer),
      ),
  );
});
